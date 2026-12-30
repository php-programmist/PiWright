# Changelog

## v1.1.1 (2026-12-30)

### Fix
- A partial project-settings patch no longer writes null for omitted keys, so kanban, GitLab and other per-project overrides stay. Only `expandedProjects` still clears keys missing from the patch; an explicit null still resets a field (4b0051c)
- Pasting a large image no longer drops the RPC socket. Base64 encoding yields to the event loop, and a ping timer that fires only because the UI thread was stalled is discarded instead of closing a live connection. Attachments over 32 MiB are rejected before they are sent (8733c7c)
- When pi exits mid-turn the session entry stays, the turn ends with a "pi exited" banner, and the next prompt starts pi again from the session file. Abort of a hung pi restarts the connection instead of answering "unknown host" (866ceb8)
- A handoff child session inherits the parent's Telegram and share toggles (b106734)

## v1.1.0 (2026-12-28)

### Added
- Middle-click a tab header to close it — sessions, project tabs and terminal tabs — on the same path as the close button. A click inside a rename field does nothing (b44c7a8)
- Git panel file and folder context menu: diff, editor, stage/unstage, rollback, delete, add to `.gitignore`, file history in the Git Log dock, a blame tab, conflict resolution, copy path, reveal, chat context and deploy sync. A click on a selected row applies to the whole selection; a folder applies to its subtree. New RPCs `git:ignore` and `git:blame`, and `git:log` accepts a path filter (5c9e05b, d57a6c2)

### Changed
- Database settings tab always shows the connection form. The connections list stays only in the DB side panel, and the Cancel button is gone — the tab closes with its close button (968dd8d)

### Fix
- Find in Files on WSL and SSH projects runs `grep` inside the project instead of walking the UNC share, so a large tree returns hits instead of an empty truncated search. The early-stop notice is orange and no longer sits next to "No matches" (3224706)
- Session list and tab order stay put when a status update arrives. A new session still appends at the end (1f1c50c)
- The WebView2 context menu is suppressed except on inputs, text areas, editable fields and links, so panel menus open instead. Monaco still shows its own menu (d427dd2)

## v1.0.1 (2026-12-27)

### Added
- HTTP client parity with the previous app: the whole `.http` file is parsed and the request is picked by `requestIndex`, `Authorization: Basic user pass` is sent base64-encoded, `< ./file` bodies are read from the project, the `@no-redirect` and `@timeout` tags work, `>`/`>>`/`>>!` write the response into a project file, and `{{$auth.token("id")}}` resolves OAuth2 tokens (password, client credentials, authorization code, refresh) from `Security.Auth`

### Changed
- The GitHub release body is the `CHANGELOG.md` section for the version instead of a bare Full Changelog link
- The bare binary asset is named `-portable` to tell it apart from the NSIS setup

### Fix
- npm packages ship a README and a `Changes in <version>` section taken from `CHANGELOG.md`; `piwright-server` and `@php-programmist/core-*` no longer publish without README data

## v1.0.0 (2026-12-26)

### Added
- Rewrite of the app on Tauri 2 with a Rust core (`piwright-core`) in the app process: no separate server process, and the same binary serves the window, the headless web UI and the phone
- WebSocket RPC replaces the Electron IPC boundary — the window, the headless UI and the phone share one contract; a method not ported yet answers `not_ported`
- Headless mode: `--headless` runs the same binary without a window and serves the full UI on a loopback listener, with a per-launch secret in the URL
- npm channel: `npm i -g piwright-server` installs a launcher plus the platform binary from `@php-programmist/core-<platform>` (`win32-x64`, `linux-x64`, `darwin-x64`, `darwin-arm64`); `pi` comes as a dependency; the launcher starts the headless server
- macOS support: data dir `~/Library/Application Support/PiWright`, FSEvents file watcher, Homebrew shell paths, `enc1` secrets; distributed through npm only, without an `.app` bundle
- Linux support: deb and AppImage packages, `$XDG_CONFIG_HOME/PiWright` data dir, WebKitGTK window, native and SSH pi backends
- SSH backend covers the whole project surface through a `ProjectFs` abstraction: attachments, kanban boards and attachments, git checkpoints, commit-message generation, MCP and skills, git, terminal, deploy and GitLab
- Kanban `Blocked by` links between cards, including cards on another board or in another project, with a reverse view on the blocking card
- Code checkpoints on rewind: the working directory is restored from a snapshot taken before the next prompt, on native, WSL and SSH projects
- Session prompt queue controls: clear, remove, take back into the composer, convert between steer and follow-up
- New channels: `ssh:test`, `ssh:list-dir`, `ssh:forget-host-key`, `sounds:upload`, `remote:share-session`, `fs:list-dir`, `git:generate-message`, `session:abort-retry`, `session:fork`, `session:edit-prompt`, `session:commands`, `session:set-thinking`, `session:context-breakdown`, `session:schedule`, `sessions:transcript`, `sessions:delete-history`, `deploy:rename`, `deploy:delete`, `deploy:stat`, `deploy:copy`, `deploy:download-here`
- Windows installer (NSIS, per-user) with a WebView2 Runtime pre-check; Linux deb and AppImage
- Update cycle: the app reads `latest.yml` from the configured feed and shows a banner with the new version and What's new; "Download" fetches the installer into `<userData>/updates/` and verifies its sha512 against the manifest, "Restart to update" runs the NSIS installer silently (`/S /UPDATE /R`) and exits the app, "Don't offer this version" persists `dismissedUpdateVersion`
- UI: error toasts instead of `window.alert`, one Escape handler stack, link tokens no longer split markdown code spans, a stopwatch pill for slow tool calls (60 s threshold, yellow/orange/red at 5/10/30 minutes), the last active chat tab persisted per project, a closed session appears first in history, an add-project modal with a trust checkbox, and a phone UI rework (tabs, feed, composer, dialogs, todos, loop, kanban panel)

### Removed
- Built-in browser: browser panel, tabs, named profiles, cookie import, per-origin zoom, docked DevTools, element pick, draw overlay and the CDP proxy with its agent browser tools. `browser:*` channels are not implemented
- Background sessions and the daemon: no `--daemon`, no `daemon.json`, no version-skew/rekey, no background-session counter, no eject or stop-all buttons, no `notifications.backgroundGraceMinutes`. Sessions live in the app process and stop with it
- electron-updater: no diff/blockmap updates, no `.blockmap`/`.sig` artifacts, no SignPath code signing
- `ipcMain` / `contextBridge` preload
- Chromium crash recovery and the `no-sandbox` flag
- Tray icon
- Headless `--tls-cert` / `--tls-key` flags and non-loopback binding
- The old `piwright-server` headless server package (Node, with pg/mysql2/ssh2/node-pty) — the `piwright-server` name now ships the Rust launcher that starts the app with `--headless`

### Changed
- The data dir is shared with the previous app: `%APPDATA%\PiWright` on Windows, `$XDG_CONFIG_HOME/PiWright` on Linux, `~/Library/Application Support/PiWright` on macOS; `PIWRIGHT_RUST_USER_DATA` overrides it
- Secrets are stored only in the new formats: `dpapi:<base64>` on Windows, `enc1:<base64>` (AES-256-GCM, key file mode 0600) elsewhere
- `settings.json`, `window-state.json`, `token-stats.json`, `changelog-cache.json`, `scheduled-prompts.json` and `update-state.json` are read from the shared data dir; settings keys of dropped features (`backgroundSessions`, `browserEnabled`, `browserAgentPanel`, `singleLineTools`) stay on disk and are ignored
- Prompt attachments live in `.piwright/attachments`; kanban attachments no longer edit the project `.gitignore`
- Git operations shell out to the `git` CLI on every backend (native, WSL, SSH); the git log graph is cached by a refs fingerprint
- The phone UI is the same bundle as the desktop UI over the same `/rpc`; the phone sees only sessions shared with it
- Revealing an MCP config or skill over SSH downloads a read-only copy into `<userData>/ssh-reveal/<serverId>/` instead of refusing
- Headless login uses a per-launch secret in the URL instead of the phone PIN; the phone remote is not started in headless mode
- SSH MCP probing runs a real stdio/HTTP probe on the server instead of reporting that probing is unsupported
- SSH agent auth (`auth: 'agent'`) works everywhere SSH is used — the SSH transport, terminal, deploy, database tunnels, MCP, git and files: `SSH_AUTH_SOCK` on Unix, `\\.\pipe\openssh-ssh-agent` with a Pageant fallback on Windows; `PIWRIGHT_SSH_AGENT_PIPE` overrides the Windows pipe

### BC
- No built-in browser — the browser panel, its agent tools and the CDP endpoint are gone
- No background sessions — closing a session or quitting the app stops its pi process; interrupted turns are not resumed
- Secrets from the previous app are not migrated: the Telegram token, SSH passwords/passphrases and database passwords must be entered again
- The headless server accepts a loopback `--host` only, has no TLS flags and requires the launch secret; the phone PIN does not apply to it
- macOS has no `.app` bundle, and headless mode does not start the phone PIN remote
- HTTP client: Basic auth, file body, redirect, timeout and response tests are not ported; OAuth tokens live in memory only
- Loop: loops are not restored after an app restart, and the idle pi process stop (`idleProcessMinutes`) is not implemented

## v0.13.1 (2026-12-26)

### Added
- Extension `notify` calls are forwarded into the chat feed: `decodeExtensionUi` decodes `notify` with ANSI stripped, `notifyType=error` becomes an error entry, and SessionHost emits it as a notify event, so extensions can print into the transcript. The renderer already drew notify as an info entry; the phone UI handled it through raw frames (139ccf3)

### Changed
- Info lines render as left-aligned bordered blocks: contrast text color, blue rounded border, `pre-wrap` so a multi-line notify reads as one block (f999b0f)

### Fix
- Both MR pipeline GraphQL queries (`mrPipelinesQuery`, `mergeRequestPipelineQuery`) were missing one closing brace, so `glab api graphql` exited 0 with a GraphQL error and the MR tab silently showed no pipelines while the MR meta badge (REST) kept working. Brace balance is asserted in vitest (bbb77a4)

## v0.13.0 (2026-12-19)

### Added
- Kanban workflow modal exports every column as one markdown file (one H1 per column) and imports it in one step. Matching columns replace their text; a column missing on the board is inserted right after its left neighbor from the file (at the start when that neighbor is absent); columns not in the file stay. A body line that looks like a heading is escaped on export and unescaped on import, including a line that was already escaped. An empty body deletes that workflow. A bad file does not change the board, and cancelling the file dialog shows no banner (6a9234c)
- Session history loads a short tail when a project opens: three visible sessions, their subagent transcripts, and one probe. Show less sits in the History header and at the bottom. Until the full list is cached the button is Show all with no count and the loader stays under the three rows; after that, Show less and Show all (N) use the cache. Searching the panel loads the full catalog once. Link chips and Search Everywhere still see the full history (3d17dbb)
- Sessions-by-status: each Read row has a close button, same path as the project session list. Other groups have none. The click does not open the row (d01f317)
- Agent tool `notify_telegram` sends arbitrary text through the configured bot when a token and chat id are set. The session toggle and event checkboxes do not gate it. The tool answers `queued` immediately; Telegram API errors are not returned to the agent. Missing token, chat id, or empty text is an error and nothing is sent. The message is prefixed `project · title:`, same as event notifications. The phone UI does not open a dialog for this call (abc81e4)
- GitLab MR tab lists every pipeline for that MR and draws the latest as stage circles (color is the worst job in the stage; a click expands the job names). The MR list shows the same circles without names, and clicking a circle does not open the MR. One GraphQL query per screen; a GraphQL failure keeps the status already shown. A pipeline row opens the existing pipeline tab (82775d5)

### Changed
- Projects panel: the chevron collapse strip is gone. The folder icon opens and closes the panel, and session counters sit under the icon whenever the count is above zero. The folder button stays unhighlighted while the panel is hidden. The status panel closes with the same minus (ace91eb)
- On startup only the last open project stays expanded (last open project, else the active session's project, else the first in the list). That map is written back so a project file cannot expand the others. A later reload in the same session does not collapse projects expanded after start (c2b17d9)
- GitLab Retry and manual Play moved off the pipeline header onto the job row: Retry for success, failed, or canceled; Play only for manual. Other statuses have no icon. There is no confirm dialog. Cancel job, cancel pipeline, artifacts, and the browser link stay in the header. The click uses that row's job id (05b39f9)

### Fix
- Token statistics walk session files recursively, so nested subagent sessions count. The model key stays the bare name from the transcript (244c748)
- Opening a restored tab or a history session no longer flashes New Chat during the pi handshake. The last real title is cached on the open tab and used only as a display seed; it is not written back with set_session_name, and New Chat itself is never cached. After the handshake the name from the session file replaces the seed (953a9f5)

## v0.12.1 (2026-12-18)

### Fix
- Link chips in the composer, card description, and comments size to the visible name instead of the raw token. Session names truncate at 20 characters with the full name in a tooltip; Backspace still removes the whole token, and undo restores the token rather than the spacer (7c924a8)
- Handoff accepts a WSL guest POSIX path (`/home/...`) and matches it to the registered `\\wsl.localhost\<distro>\...` project, so the child session opens in that project instead of failing with project not found (3c673d7)
- Kanban column workflow text autosaves (2s debounce, and immediately on blur, Ctrl+Enter, Collapse, column switch, and modal close) and the editor stays open. Empty text is not sent and does not delete an existing workflow; Collapse only closes the column editor after flushing (d68ec63)

## v0.12.0 (2026-12-16)

### Added
- GitLab (Settings → Advanced, off until enabled; needs `glab` on the project backend, already logged in — PiWright stores no token or host). A tanuki icon on the right rail, just after Git, opens a panel of open merge requests and pipelines for the selected repo. An MR opens in a center tab: title, description, author, source → target, state, comments, Approve, and Merge (squash and delete source branch; both hidden once the MR is merged or closed). Checkout and diff are a second toggle, off by default (`glab mr checkout` in this repo, no worktree and no clean or stash; the changes list shows +/- counts, survives tab switches, and opens each file in the diff view, including older glab output that has no `diff --git` header). Create MR is a modal; the title is filled once with the oldest commit subject on source and not on target. A pipeline opens in a center tab with jobs, a log snapshot (ANSI stripped, last 200 KB), retry, cancel, trigger, and artifact download as a zip. The MR list shows head-pipeline status. While the pipeline is still running the button is Set to auto-merge (both `auto_merge` and `merge_when_pipeline_succeeds`, so GitLab before 17.11 does not merge immediately); glab stdout is framed, and Cancel auto-merge stays while GitLab holds the flag. Open MR and pipeline tabs refresh every 60s and show a spinner until the first response. Settings → Notifications can play a sound when a watched pipeline flips to success or failed (1485ade, caa5705, 638b1ad, 7bef661, d0462e6, 147864d, 127425a, d000d77, 9953259, 4357318, b2708f6, 3b12c2e, dba7c8e, 21a1f64)
- GitLab agent tools on new sessions while GitLab is enabled: list and view MRs, diff, checkout, approve, comment, create, and CI list, pipeline, log, retry, cancel, trigger, and artifacts. The merge tool is registered only when "Let the agent merge merge requests" is also on (`PIWRIGHT_GITLAB_AGENT_MERGE=1`); the Merge button does not depend on it. A session already running does not gain the tools until it restarts (1e04b8a)
- Git push dialog: when the branch has no new commits, the dialog lists local tags that are not on the remote and can push only those, without moving the branch. A Force push button (`--force-with-lease` only) sits next to Push when the branch has an upstream and the dialog was not already opened as force; it does not wait for the ahead/behind sync (86ebee4, eff250f)
- Git log: the pushed part of a feature branch and the unpushed tail use their own colors (base commits stay on the lane color; base is `origin/HEAD`, else `origin/main`, `origin/master`, `main`, or `master`). Right-click a tag to rename or delete it locally; annotated tags keep their message; remotes are not touched (1217c0d, 9e21f43)
- Project and branch rename open a centered dialog, same as renaming a file. An empty name cancels and no longer resets the project display name to the folder name (56377ba)
- Kanban: drag a column by its header to reorder it. Picking a task names the session after the card title and writes one session-link comment; the agent no longer has to call `rename_session` and a separate link comment after pick (1e52e9e, 07dc416)

### Changed
- Windows and Linux hide the menu bar. Accelerators stay (Ctrl+C/V, Ctrl+,, Ctrl+Shift+S, browser zoom and DevTools). A single Alt does not bring the bar back. macOS is unchanged (5a4affd)

### BC
- GitLab, checkout/diff, and agent merge are Settings → Advanced toggles and stay off until enabled. The panel and the agent tools appear only after GitLab is on; a session already running does not gain the tools until it restarts (1485ade, 1e04b8a)
- The Windows and Linux menu bar is hidden. Hotkeys still work; Alt does not show the bar (5a4affd)

### Fix
- File tabs keep their scroll position (and Monaco view state) when switching tabs or between Source and preview. The HTTP Run action waits until the file model exists (59f78d0, 24dd9b9)
- An expanded tool block keeps the header truncated, including on the phone remote UI; the full command stays in the body (3eabf73, 4f5fd8f)

## v0.11.0 (2026-12-08)

### Added
- Find in project files: Ctrl+Shift+F opens a bottom dock (case, whole word, regex, file mask) that skips dot-directories, `node_modules` and other build dirs, and caps matches, files read and time. A hit opens the file on that line; in markdown live preview the matching block flashes for 2s (the table row or list item, not the heading above). A magnifier on the lower right rail reopens the same query, and opening search or another bottom dock closes the others (9bb5752, c3efa8f, da26f7d, 2836d85, 6111be9, e955be9)
- Kanban tools take an optional `project` folder (absolute or session-cwd-relative) so the agent can read and write another project's board. With `project` set and no boards, only `kanban_create_card` creates a Default board; other tools return an error and leave the catalog alone. `Board not found` includes the board name and id (9652bba, b4da1e0)
- Kanban card modal header has an expand control that opens the card in its own tab and closes the modal (ee2e9c5)

### Fix
- Git: a push with no upstream previews only commits that are not already on any origin branch (or the nearest other local branch when origin has none), instead of the whole history, and an empty preview no longer disables Push for a branch cut from an already-pushed parent (46925f5)

## v0.10.1 (2026-12-07)

### Added
- Per-project advanced feature overrides: the project `⋯` menu → Settings opens an "Advanced features" tab (native and WSL projects only; SSH has no own settings file). Each feature toggle can be turned on or off for that project without changing the global defaults. Overrides are sparse and live in `<project>/.piwright/settings.json` under `advanced`: no key means the global value, a value equal to the global one drops the key, and "Sync with global" clears the whole set; SSH projects keep the global flags (d488421)
- Two new advanced toggles, off by default globally and as per-project overrides: "Automatic session titles" (disables only the title generated from the first prompt — manual rename and the `rename_session` tool keep working) and "Session handoff" (when off, the handoff button is hidden and the tool is not installed for new sessions; an already running session keeps the tool until it restarts) (d488421)
- A feature disabled for a project hides its UI in that project and is not loaded as an extension for that project's sessions (handoff, loops, kanban, browser). A per-process service (daemon, browser CDP) stays alive when the feature is on globally or in at least one project (d488421)

### BC
- Automatic session titles and Session handoff are Settings → Advanced toggles and stay off until enabled. Manual rename and `rename_session` still work. A session already running keeps the handoff tool until it restarts (d488421)

### Fix
- Chat: after the idle pi process is restarted, the replayed history is now a snapshot — entries replace the feed and the pending-echo counter resets — so prompts and answers no longer print a second time below the new prompt, and the just-sent prompt no longer jumps above the replayed history and looks lost. The feed window also resets to the tail when the list shrinks (017c79f)
- Settings: the global "Agent can open the browser panel" checkbox is now saved (it was missing from the allowed `settings:set` keys) (d488421)

## v0.10.0 (2026-12-04)

### Added
- Git: push and force-push open a dialog that lists the commits about to be sent and the tags on those commits; tags are pushed only when the checkbox is on, and Ctrl+Shift+K opens the same dialog for the current branch (839f1c1)
- SSH: a saved server can set a working directory that replaces the login home for terminals; the project's own server still opens in the project directory (59c790f)
- Terminal: the new-terminal profile menu lists saved SSH servers and opens the chosen server as a tab in the current project (a75ab57)
- Tabs: the tab context menu copies the absolute path, and the relative path when the tab's path is inside the project; SSH paths stay forward-slash (b159e52)
- Browser: Draw annotates a captured viewport screenshot (rect, arrow, pen, text, undo) and inserts the PNG into the composer, including a crop of the last rectangle (eb5c357)
- Browser: element pick in the address bar arms inspect mode; a click inserts a markdown grab of that node into the composer and leaves the caret where it was (b306e4e)
- Browser: while the agent drives a tab, the click target is highlighted for 1.5s and a badge stays on the tab for 20s after a click, fill, or navigation (e6f53a8)
- Browser tools: `browser_navigate`, `browser_click`, `browser_fill`, `browser_snapshot`, and `browser_screenshot` take a `tab` (id from `/json/list` or a 1-based index); snapshot refs stay on their tab, and a background tab is clicked with `element.click()` because mouse input never reaches a detached view (3c2cdc4)

### Changed
- Open tabs stop the pi process after the session has been idle (Settings → Advanced, default 10 minutes; 0 stops as soon as the turn ends). The tab and transcript stay; the next prompt starts pi again. A running background subagent keeps the process alive (a9f36d0)
- Handoff copies the parent's enabled Telegram and share toggles onto the child session and persists them once the child session file exists (4c216f9)

### BC
- Browser CDP proxy requires a per-launch token. WebSocket is only `/devtools/browser/<token>`; HTTP `/json/*` is only under `/<token>/`. A bare loopback port is no longer enough to call `Runtime.evaluate`. The endpoint given to the agent is `http://localhost:<port>/<token>` (`PIWRIGHT_BROWSER_CDP_PORT` stays a bare port) (959dae4)

### Fix
- Markdown: the code-block copy button no longer opens the live editor (4625a6c)
- SSH server settings: Check, Forget key, Edit, and Delete stay on their own row when the host string is short (626ae04)
- Context breakdown: the system-prompt bucket is measured by replaying the system message and the current tool list; tool results are estimated at chars/3, so tokenizer error no longer inflates that bucket (aff7f72)
- Session titles load provider extensions that call `registerProvider`, so a model registered by a package (for example `xai-auth`) is no longer shortened to 20 characters (ef00386)
- Composer: after dragging the composer taller, the prompt field stretches with the block instead of collapsing to its row count (2b8ab3b)

## v0.9.1 (2026-12-03)

### Added
- Browser: per-tab mute with audible and muted indicators; per-origin zoom on the Chrome 11-step ladder, persisted per profile, with a zoom popup and a View menu so Ctrl+/-/0 zoom the browser tab instead of the app window; docked DevTools at the bottom of the browser panel with a draggable resizer that follows the active tab (cf4e216, d49217f)
- Usage limits: when an xAI provider (`xai` or `xai-auth`) is active, the app sends `/xai-usage status on` so subscription limits show in the existing extension status line — only if that provider's extension lists the command (3d74521)

## v0.9.0 (2026-12-02)

### Added
- In-app browser panel: tabs, address bar with Chrome-style autocomplete over visit history, per-profile visit history, closed-tab reopen (Ctrl+Shift+T), named profiles with cookie import (Netscape/JSON/Chrome), CDP proxy exposing browser tools to the agent (navigate/click/fill/snapshot/screenshot), and an optional setting letting the agent open the panel itself (37ecffd, fa56db5, a5d1286, 5ba0c5d, 5b17cff, 48a66a9, 5a3e46e)
- Deploy panel: remote host file tree with automatic SFTP deployment, remote file editing with save-upload, remote file operations (upload/download/permissions/cut/copy/paste/compare), folder compare sync tab with folder grouping and symlink resolution, per-target sync exclusions, file transfer log dock panel, fast WSL change detection via find inside the distro (2b18ced, a6f9f36, b99d0c8, b56a61e, 972cd41, 5f84247, b0cf9ed)
- HTTP client for .http files (JetBrains format) with env files resolved relative to the .http file (61a5213)
- Handoff: transfer a task to a new linked session with model, thinking level and project choice (d22e22e)
- Git: repository selector for projects with nested or child-only repos — in the git panel and the app header, persisted per project (451d884)
- Files panel: drag&drop move of files and folders (fbb1c04)
- Git panel: amend mode for commits (a598320)
- Git: Checkout Problem dialog on blocked checkout (35ccd56)
- Lazy project loading on startup (c7f9345)

### Changed
- Loop: user Stop pauses the loop instead of letting it continue (58a60aa)
- Active branch shown first in the header branch selector (e71229e)
- Open file from diff: F4, header button, GitLog file context menu (e6076d9)

### Fix
- Error banner and inline error entries no longer squeezed to a sliver by flex shrink (ecaa895, bd873bb)
- Error recovery: sanitizable banner with dismiss, working Stop on hang (e836382)
- SSH badge shown for ssh projects in the header project selector (daeb4b3)

## v0.8.1 (2026-11-30)

### Added
- Chat: copy from agent replies — copy button under the reply (next to fork/rewind), right-click "Copy" context menu on selected text, optional auto-copy-on-selection setting in Settings → General, off by default (f6076dd)

### Fix
- Databases: changing any settings no longer wipes stored connection passwords (root cause: the settings handler cleared db-secrets by the merged connection map, which temporarily loses connections of unreachable native/WSL project dirs; secrets are now removed only explicitly — connection delete or project removal) (944f0b3)

## v0.8.0 (2026-11-29)

### Added
- Kanban: acceptance checklist on cards — the agent proposes 3–7 verifiable criteria after clarifying questions, both agent and user can add/edit items, only the user toggles done; checklist section in the card body between description and Q&A (9a97231)
- Kanban: ask_question Q&A pairs are recorded automatically into linked cards and shown in the card body between description and activity (717b376, 2ef4997)
- Kanban: multiple workflows, one per column; new workflows can be added from the board gear modal (ea4ab76, 116c2ee)
- Kanban: agent role badge on card comments (6f009da)
- Daemon: sessions interrupted by a daemon kill (app update, crash) auto-continue with a "Continue" prompt after app restart (fa24b08)
- Chat: retry banner for pi auto-retry with countdown and Cancel / Retry now actions (d90c16d)
- Sidebar: left rail with Projects and Sessions-by-status panels; settings button lives in the rail; collapsed status groups keep their title and show a colored count badge only when the count is above zero (e3431fd, 65551ef, 20abb26, 9ab3e46)
- Files: Source toggle for markdown files switches between the rendered view and plain text (db0af41)
- Files: drag a file or folder row into the prompt to insert its @path (1507462)
- Git panel: checkboxes for mass actions — stage, unstage, rollback, delete (d21d901)
- Token statistics shortcut in the app header next to the ahead/behind counters, opens the stats modal filtered by project (48baee9, 3e23139, a5771ec)

### Changed
- Kanban: pick_task accepts a card id and no longer moves the card — agents move cards themselves according to the workflow; the default workflow includes an explicit "move to In Progress" step (0444c74, 8e0bc25)
- App version and update offers moved from the projects panel footer to the app header right edge (627eb93)

### Fix
- Chat: ask_question choices and input/editor dialog drafts persist across tab switches (832c94b, 1301e68)
- Chat: pending question cards are restored after an app restart while a session waits on ask_question (e541e2b)
- Kanban: card edits survive concurrent board writes (2cf257e)
- Projects panel: empty footer strip is no longer rendered when there are no background sessions (0913432)

## v0.7.0 (2026-11-28)

### Added
- Databases: per-project PostgreSQL/MySQL connections with SSH tunnel support — database tree panel in the right rail, connection management UI (gear menu, dedicated edit tab), schema picker in the connection form (6b441fe, 6b0bfb3, 0435a23)
- Databases: table data tab with grid, pagination, sorting, filters and inline row editing with a pending-changes buffer (e6547c5, 0cadf02)
- Databases: SQL console tab with Monaco editor, results grid and query history (5fffe4b)
- Git: multi-repository support in Git Log and Git panel (790f01d)
- Per-project settings in `<project>/.piwright/settings.json` (a7aa940)
- Chat: per-call diff tab for edit/write tool blocks (6744ec2)
- Thinking level remembered per model and restored on switch (e97c67c)
- Close buttons in git, files, kanban and DB panel headers (a028b25)

### Changed
- Kanban boards moved from `.pi/kanban` to `.piwright/kanban`; migrated automatically on first open, including merge when both directories exist (93dc972, 650a375)
- Loops restored from settings after app restart now start paused and must be resumed manually — fixes double-triggering when a dev build or second instance shares the settings file (1d22d91)
- Panel header icons unified to 18×18 SVG across Files, Git, GitLog, terminal and DB panels (0b85394, 1e40589, 0b0c731)

### Fix
- piwright-server npm package: missing pg and mysql2 dependencies broke clean installs (fb5654c)
- Web mode: hardened RPC WS transport (fragment caps, error frames, dispose), packaged headless boot, upload size caps and error surfacing, local-only channels rejected for non-loopback peers, shared enc1 secret codec (21282fb, e433a07, 9dc195e)
- Linux port: aplay/afplay sound fallbacks, POSIX terminal profiles, platform-filtered project kinds, UNC path handling (cb50976)
- Loops: distinguish "turn ended with an error" from "failed to start next iteration" in the stop reason (ec2bcd1)
- Kanban: autosave card details and keep comment drafts (65fd291)
- Background session leak when background sessions are disabled (d065d9d)
- Files: resolve full project entry for restored tabs so SSH projects work without sessions (a96440b)
- Markdown code blocks flickering on re-renders (fb2f0ad)
- CI: pin Linux release build to ubuntu-24.04 for a glibc 2.39 baseline (a4f4f2a)

## v0.6.2 (2026-11-27)

### Fix
- Update flow split into two explicit steps: "Download" fetches the update, then "Restart to update" installs it and relaunches the app — the app no longer quits on its own right after downloading (update is never installed without an explicit user click)
- Forked and subagent sessions can be opened in chat again after their tab is closed: play button on child rows in the sessions panel and "Open in chat" in the transcript view attach a live session to any child transcript (previously they were read-only transcripts forever)

## v0.6.1 (2026-11-27)

### Fix
- Linux AppImage failed to start on most distributions: node-pty was compiled against glibc 2.42 on the CI runner, now the Linux release build is pinned to ubuntu-24.04 (glibc 2.39 baseline) (44dec74)

## v0.6.0 (2026-11-26)

### Added
- Background sessions: agent sessions run in a separate daemon process — closing a tab keeps the session in the projects panel (a running one gets a play/attach button) while its turn keeps running, sessions survive app restart and reopen from history, open tabs are restored on startup (3f9d44e, 7eaef58, fba1584, 1479bbb, 7883947, 80c5152, 679a27b, 2a9d4ac, 6dc0b0c)
- Background session notifications: sound and Telegram alert when a background turn or dialog finishes; configurable idle grace before a finished session is stopped (1dc45ea, 88ab20c, a8bef77)
- Background session controls: "Background sessions" toggle in settings, eject button on running tabs and session rows, footer counter with a popup list of background sessions and stop-all (0056be3, 4af9f9e, c005944, d494ff9, 339dacd)
- Web mode: the full PiWright UI in a browser — transport-agnostic RPC layer, headless server with the static renderer, browser replacements for native dialogs, PIN auth with same-origin checks and TLS for LAN, published as the `piwright-server` npm package (e09ea03, f410464, 961a22a, 67db418, a8a9473, 9b063af)
- Linux support: AppImage and deb packaging, Linux CI release pipeline, platform-aware paths, sounds, terminal profiles and safeStorage fallback (c095da9, 3dd35a2, e5e9bb4)
- Kanban boards on the phone via remote mode: board tree, card editing, comments, column loops (a6198d7)
- Git: push/force-push and pull (rebase/merge/fast-forward) in the branch selector with ahead/behind arrows; Resolve Conflicts dialog (Yours/Theirs/AI per file, Continue/Abort) and rebase items in the branch submenu (0aaca5e, efc6830)
- Models settings: "Copy to" menu covering Windows/WSL/SSH backends and a raw models.json editor with validation (c8fc2b5)
- Files: "Show in folder" context menu item for files and folders (fc00ec6)
- Loops: survive session detach/attach and app restart; a turn ending with a model error stops the loop (0aa6970, 22ef3b4, 5e8c976)
- Release notes are published automatically to GitHub Releases and the npm package README (fb06883)

### Fix
- Pasting non-image files into chat was silently dropped (9d70218)
- Cyrillic attachment names mangled to underscores (af62bcd)
- "Updated" popup showed the old version instead of the current one (0f7e3f1)
- Transcript tab stretched the tab bar (4c4d593)

## v0.5.0 (2026-11-25)

### Added
- SSH backend: run pi on remote Linux servers over SSH — ssh2 transport (password, key + passphrase, ssh-agent), remote projects with file/git/terminal/kanban parity over SFTP, host-key verification (accept-new), secrets kept out of settings.json. Known limits: no live file watching, no MCP probe, token stats skip SSH roots. (93b2400, bfbc011, f42c4cc, 3d432dd, 62114e4)
- SSH settings tab: server CRUD with live connection test (reports the resolved pi path), "forget host key", secret fields; remote directory browser in the add-project dialog; SSH tab in Models settings. (bfbc011, 62114e4)
- Rewind: button under assistant answers, on one row with fork, rolls the session and code back to that point — session forks to a new branch, working directory is restored from a snapshot taken before the next prompt, current state is saved to git stash as a safety net. (cacc10f, bdfd05f)
- Token usage statistics (File → Statistics, Ctrl+Shift+S): in/out/cached-read bar charts per day, month, year or custom range, project/model/metric filters, totals row, grouped/stacked modes. (f649b3c, baef6f4, 39f43b3)
- In-app changelog: click the version in the projects panel footer for "What's new" (GitHub API with Atom-feed fallback, offline cache); "updated to X" popup after installing a new version. (d728120, cf22a66)
- Explicit update flow: updates are no longer downloaded silently — a banner offers "Download and install" or "Don't offer this version". (37c3ec3)
- Kanban link tokens in input fields (prompt, card description, comments) render as badges with task/session names; Backspace next to a badge deletes the whole token. (afaf415, f981a25, ecc1b60)
- Crash recovery: if the renderer process crashes, a native dialog offers Reload / Restart without sandbox / Close instead of a blank window. (8ad4088)

### Changed
- Skills and MCP tabs open for the project of the active tab set, not the globally active session. (55e2a14)
- Fork marker moved to the start of forked session names so it stays visible in the UI. (15ae9e7)
- README: code signing policy section (SignPath Foundation). (f87a5de)

## v0.4.1 (2026-11-25)

### Added
- Kanban link chips: "Copy task link" in the card context menu and "Copy session link" in the session tab menu; `kanban:task:…` / `session:…` tokens render as clickable chips in the chat feed, card description and comments — a task chip opens the card, a session chip activates a live session or restores it from history (3344b1a, fa75067)
- Dedicated kanban task tab: a card can be opened as a full tab (card context menu → "Open in separate tab", or click a task chip) with the same editor as the board modal; tabs persist across restarts and group with board tabs (032e4af)
- Session task chips in the chat header: board cards linked to the current session (via the agent's session reference) show as chips left of the panel toggler, click opens the task tab (7e8ea98)
- Click a pending (not yet sent) image thumbnail in the composer to open the lightbox preview (a972283)

### Changed
- Model dropdown refreshes the catalog when it is opened (throttled to 5s) and after saving models in Settings — no longer relies only on window focus (c32f76c)

### Fix
- WSL projects: files behind Linux symlinks (e.g. `CLAUDE.md` → `AGENTS.md`, scripts with absolute POSIX targets) were listed in the file tree but failed to open — the symlink chain is now resolved through `wsl.exe readlink` (fa99926)
- Branch submenu no longer overlaps the branch popup; it opens strictly to its right (a9387ae)

## v0.4.0 (2026-11-24)

### Added
- Session queue: schedule a prompt to run after another session's turn ends or at a set time — right-click Send, cancel from the Scheduled panel; loops can be scheduled too (exit condition and iteration count captured) (0dcf54f, 829774b)
- Queue actions: no feed duplicates, convert followUp ↔ steer from the queue row, "return to composer" pencil to edit a queued prompt (2b79da1)
- Chat attachments kept in the repo root `.pi/attachments` so worktree sessions share them and survive worktree removal; image previews with lightbox in the chat feed (d62e29c)
- App header shows the active project and branch (IDE-style): project switcher, branch popup, ahead/behind arrows with auto `git fetch` every 60s (7a1d899, 4075fbf)
- Git Log: search by message or commit hash, branch filter dropdown, right-click commit menu — cherry-pick, checkout revision, reset soft/mixed/hard, revert, edit message, squash, drop commit, interactive rebase from here, new branch/tag, parent/child navigation (843ce72)
- Git Log graph now shows side branches by default (`--all` scoped to heads/remotes/tags, stash excluded) with converging lanes where branches merge (7ee0ed6)
- Kanban panel redesigned as a task tree: board → columns → tasks, per-column theme accents and counters, collapse/expand persisted, session status dots per card (busy/confirm/waiting/unread) surviving session close until the card is opened (6d87853)
- Branch switcher: pin branches to the top (📌), main/master ordered first (92f7425)
- Drag-and-drop vertical reordering of projects in the sidebar; projects are ordered by add order rather than alphabetically, order persisted in settings.json (f381745)
- Resizable composer with auto-growing prompt (up to 15 lines) and loop-exit field; drag handle, double-click resets to auto (f510d78)
- Model dropdown refreshes after a manual `models.json` edit — pi model catalog reload via embedded extension on window focus/visibility change (96476fb)
- Custom application menu: File → Settings (Ctrl+,) and Exit, localized with the app language (1d6938d, b89c2f4)
- Play button to preview the selected notification sound (c0a5560)
- Click a collapsed project's colored badge counters to expand it (d93f659)

### Changed
- Send key default is now Enter (was Ctrl+Enter); an explicitly saved setting is left untouched (8952e5d)
- Error state in UI: a turn that fails with a model error now ends as `error` — red dot in chat header, session panel, tab bar and kanban cards, no completion sound, Telegram gets an error notification with the message (f4c5560)
- Kanban panel and board view poll for live updates every 3s — mutations made by agents through the pi extension appear without manual refresh (b5892f6)
- Diff overlay: arrow keys step through the files of the selected commit or working copy (was cycling only open tabs) (08df593)
- i18n: thinking-level labels no longer show a "thinking" prefix in English; kanban themes hint has full English text (e67eb38)

### Fix
- Remote: phone-created sessions had empty model/thinking dropdowns and the first prompt silently disappeared — lazy hosts are now started on attach/create/prompt, with catalog fallback to handshake cache (b0d0694)

## v0.3.1 (2026-11-24)

### Changed
- Slash command menu matches by substring, not only prefix — `/rele` now finds `/skill:release` (20590bc)
- Kanban tabs render leftmost in the tab bar, before session tabs (719d47c)
- Advanced-feature descriptions in Settings moved into hover tooltips (18f2d0c)
- README: kanban board screenshots (ad5ff33)

### Fix
- Loop "exact count" ran one extra iteration (e19e9b3)
- Context breakdown popover could overflow the viewport near the left edge (3d44a21)
- Kanban CAS retry budget raised to 10 attempts with wider jitter — parallel agent mutations on one board no longer exhaust retries under load (4ec2a30)

## v0.3.0 (2026-11-23)

### Added
- Kanban boards: full kanban system — boards panel in right rail, card DnD, card modal (scoped to its board tab) with properties rail and activity feed, column/card menus, comments with images and clickable session/commit chips, workflow editor (abe382a, 27bc4db, f02d450, b66cdec, 9beaccb, befaa04, 0c30d94, 8d66136)
- Kanban agent tools: card, column and workflow tools; pick_task/get_card return comments and card image attachments; board name is included in kanban prompts and loop exit conditions only when the project has multiple boards (38c6a02, 7098670, 9d272ff, dade08a, 9f91e3e, b7d5fac)
- Kanban durability: cross-process board file locking, atomic writes with fsync, corrupt-file quarantine, stale-rev UI guard (c39b2b3, 1a33a0c)
- Kanban board themes: 4 built-in themes, Appearance theme manager, import/export JSON (41dcaf6, e9c39ea, 6c43e0d)
- Search Everywhere overlay on double Shift (edb3a74)
- Loop: sync worktree branch before iteration spawn (5638543), copy model and thinking level to spawned session (ad72da7), optional exit condition (9b84a47), close-parent-session setting (03be3f9), "Loop completed" Telegram notification (7a93671)
- Chat feed: live tok/s during streaming (35c8e3f, 59a4f1b), per-bucket context token breakdown popover (5da40fd), turn timer with live ticker (1dc2b0f), copy button on code blocks (1daaabd, 89a5948), view-diff button for write tool blocks (82240a7), full command shown when expanding tool blocks (28de2f6)
- Terminal: cmd profile, copy selection to clipboard (21231a6)
- Sessions: history search (d5ed11b), rename via modal dialog (829392a), MRU tab restore + Ctrl+Tab switcher (5e6026c), type icons on workspace tabs (a00a91e), new-session/new-worktree buttons in tab bar (85f26a8)
- Projects sidebar: resize and collapse (12b82f2), active project highlight (9e55ce2)
- Remote: static PIN setting (f590b74), WS server start retry with backoff and Retry button (cbcf541), web UI follows app language (4b10568)
- Open file tabs from chat links (22ef357)
- Launch minimized via --minimized flag or PIWRIGHT_MINIMIZED=1 (118be07)

### Changed
- Feed virtualization: fixed-size virtual window reuses DOM entries for long sessions (19c255c)
- TTFB metric renamed to TTFT across UI and tests (bf2aa9b)
- Shiki switched to JS-regex engine — wasm blocked by CSP in built app (ad632be)

### Fix
- Terminal: Ctrl+C and Ctrl+V sent wrong characters on non-Latin keyboard layouts (b342b16, 5c04ed4)
- Terminal lost on project switch; WSL terminal spawn failed silently (5421ff2, 9f899cb)
- Images in markdown live preview not rendering (28ae72f)
- Feed: restored long sessions had broken scrollbar and blank viewport (e17e432)
- Sessions: tool-call markup leaked into generated titles (50b6854); history not refreshed after manual close (3b31ebd); loop auto-closed session missing from history (c2ee253)
- Thinking level reset to default after model switch at session start (c65c185)
- Remote: phone-created sessions not shared, unshare from phone broken (cc6b851)
- Updater 404 caused by spaces in installer artifact name (44d233a); updater fell back to default feed when updateUrl empty (452a449)

## v0.2.0 (2026-11-22)

### Added
- Project tabs for sessions, files, diffs, MCP and skills (`2fefa4d`)
- Built-in `/loop`: agent iterations, exit condition via harness-check, `loop_stop` tool, stuck-turn watchdog, loop flags in session names and icons, settings toggle + remote UI (`515e945`, `d6bd9f7`, `9e27bd2`, `912e9a8`, `25adb80`, `c1d841c`, `46bbf44`, `4a23be5`, `1607332`, `8a55394`)
- Git Log dock in PHPStorm style: branch graph, history pagination, strict dock exclusivity (`bcde8b4`, `13b8959`)
- Prompt editing with session fork (Rewind port from jb-pi), fork after any agent reply — action buttons sit below messages, always visible (`a503266`, `9907beb`, `8bd33bf`)
- Image attachments in the composer (DeepSeek-style) and image viewing in the file browser tab (`2dc5af4`, `8dd1edc`)
- File context menu: delete/refresh/new folder-file, rename, copy path, add to chat context; shared confirmation dialog; "Refresh tree" button (`0e6db75`, `e5dcccb`, `38f13f3`, `59d462f`)
- Slash-command autocomplete in the composer (`0a462f7`, `f771904`, `2e882f4`)
- Thinking level slider instead of select (`e8dae8e`)
- Terminal: PHPStorm-style header, project from active tabs instead of active session (`a4911a1`, `5bb16c7`)
- "Waiting for subagents" status (`72574ec`)
- Settings as a modal dialog instead of full-screen view (`b661797`, `cb3fe34`)
- Full command shown when expanding a single-line tool block (`9c65c86`)
- Task checkboxes clickable in the markdown viewer (`1d23a55`)
- Markdown list continuation on Enter in the live editor (`2151a50`)
- settings.json.bak backup before every write (`83b94ac`)
- `rename_session` tool — agent names its own session, the name survives history restore (`3ef8af1`, `4590618`)
- App version in the session panel footer (`d4aefa9`)
- Remembering last model and thinking level for new sessions (`8f8f87a`)
- Closing worktree sessions before `git worktree remove` + cleanup prompt when closing the last one (`17df113`)

### Removed
- Inline git history in the panel — replaced by the Git Log dock (`13b8959`)

### Changed
- Long session history restore: replay in a single batch + window with lazy tail-forward loading (`867f771`)
- Remaining setting labels and values translated to Russian (`1e8c28e`)

### Fix
- Prompt draft stored per-session, including in remote UI (`76b95a0`, `c44b74f`)
- Duplicate turn_end/notifications after subagent turns (`de0b687`, `db3501b`)
- Remote: snapshot reads messages from get_messages, feed survives page reload; yellow tab dot only from real dialogs (`8077bbb`, `892d980`, `d020b2f`)
- Diff overlapped the tab bar (`ac5f910`)
- Status dots squashed by long titles (`a600ca3`)
- Thinking level status pushed before pi start (`1f3d287`)
- Branch list no longer disappears when opening submenu (`f5eb44f`)
- Renaming edits the clicked session, not the active one (`9977dea`)
- `realpathSync.native` for 8.3 short paths in tests (`9c7ef15`)

## v0.1.1 (2026-11-21)

### Added
- Chat with the pi agent: markdown rendering with thinking and tool blocks (collapsible, nested, single-line mode), image paste and file attachments, todo widget panel, LSP status chips, context-percentage indicator with cache tooltip, sticky scroll, hide-tools toggle, theme and chat font size settings, soft-wrap (db336c0, 5264c48, 359b7ad, 553ab36)
- Sessions panel: live status dots (pulsing blue while streaming, yellow when an answer is needed), session rename, history restore on close and delete from disk, LLM-generated 2–3 word session titles (e473b40, 249524c, 3c0c5d8, 06cd066)
- Model and thinking-level pickers available before the first prompt; Steer button and prompt queue panel with per-item remove (c85d92e, 5769651)
- Backends: native Windows and WSL with per-backend pi paths; settings screen with General/Models tabs and autosave (7adc337, a87c1a1)
- Git panel: backend-side git CLI, Monaco diff overlay, AI commit message generation, branch select and create (12070af, 553ab36)
- File browser: lazy tree panel, tabbed Monaco viewer and editor, live file watching, file links in tool blocks open tabs, file names colored by git status (4685f4e, 4ca43c2)
- Obsidian-style live preview for markdown files with editing (f6dc95d)
- Terminal: node-pty panel with xterm.js tabs, PowerShell/cmd/WSL profiles, bottom dock mode, tab rename with persistence (3fd1370, 9fac5a1, 8256a28)
- Remote mode: control PiWright from a phone browser — full remote bridge, dialog answers synced between PC and phone, unread indicators, configurable port (c26339a, e8d2025, 2bcf132)
- Notifications: sounds and Telegram notifications with a per-session toggle (c26339a, 8256a28)
- MCP servers and Skills panels (c26339a)
- Worktree sessions (2bcf132)
- ask_question dialog with a note field (04f2dc7)
- Localization: English and Russian UI (9fac5a1)
- Packaging: NSIS installer, auto-update via the GitHub Releases feed, release CI workflow on tags, app icon, dark splash, window size and maximized state persistence (65b409b, 5c7aabe, 460c0d3, 583fd22, 7f56dd3, 93b4471, 6c7a84c)
