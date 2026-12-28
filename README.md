# PiWright

![Release](https://img.shields.io/github/v/release/php-programmist/PiWright)
![License](https://img.shields.io/github/license/php-programmist/PiWright)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-blue)

**PiWright** is an open-source desktop GUI for the [pi coding agent](https://github.com/earendil-works/pi) — a native Windows, Linux and macOS app built on Tauri 2 with a Rust core and a React UI. It turns pi into a full IDE-like workspace: AI chat, agent-driven kanban, git branch graph, Monaco editor, terminal and remote access from your phone — in one window.

## Highlights

- **Windows, Linux, macOS + WSL** — pi backends: native, WSL and SSH, auto-detection per project
- **One Rust core** — services run in the app process; the same binary serves the window, the headless web UI and the phone
- **Agent-driven kanban** — the agent picks tasks, moves cards, reports via comments
- **Everything in one window** — chat, git branch graph, diffs, editor, terminal
- **Remote access** — Telegram notifications, a PIN-protected web UI from a phone, or the full UI in any browser via the headless server

---

## Features

### Chat

- Streaming chat with pi over RPC, markdown rendering with syntax highlighting
- Collapsible tool-call blocks (optional single-line mode), nested subagent tool calls as a tree
- **Steer** and queued messages: send follow-ups mid-turn or queue them for the next turn; convert a queued message between steer and follow-up, pull it back into the composer to edit
- **Scheduled prompts**: right-click Send to run a prompt after another session's turn ends or at a set time, with loop iterations and exit condition; cancel from the Scheduled panel
- Live tok/s during streaming, turn timer, per-bucket context token breakdown popover
- **Prompt editing with fork**: edit a sent prompt and fork the session from that point, after any agent reply
- **Rewind**: roll back to any assistant answer — the session forks to a new branch and the working directory is restored from a snapshot taken before the next prompt (current state saved to git stash as a safety net)
- **Built-in `/loop`**: run the agent in iterations with an exit condition, `loop_stop` tool, loop flags in session names and icons; a turn ending with a model error stops the loop; Stop pauses the loop instead of letting it continue; loop iterations inherit the parent model, thinking level, Telegram and share toggles
- **Handoff**: transfer a task to a new linked session with model, thinking level and project choice; the child session inherits the parent's enabled Telegram and share toggles. Off until enabled in Settings → Advanced (Session handoff); a native or WSL project can override that flag
- Per-call diff tab for edit and write tool blocks
- Interactive question cards (ask_question) with options, free-text answers and multi-select; choices and drafts persist across tab switches
- Extension `notify` output lands in the chat feed as a left-aligned bordered info block (ANSI stripped, multi-line messages stay one block); `notifyType=error` renders as an error entry
- **Retry banner**: when pi auto-retries a failed request, a banner shows the countdown with Cancel and Retry now actions
- Todo widget pinned above the chat, live context-usage indicator with color grading and cache stats
- Paste images and attach files (copied to `.piwright/attachments` in the repo root so worktree sessions share them and survive worktree removal), with image previews and lightbox in the chat feed; click a pending attachment thumbnail to preview it before sending
- Resizable composer: auto-growing prompt field, drag handle on the top edge, double-click to reset; after a drag the prompt field stretches with the block
- Session history with subagent sessions nested under their parent, unread dots and busy badges per project; rename sessions via dialog, search across history. Opening a project shows three sessions; Show all loads the rest under those rows (no count until the full list is cached), then Show less in the History header and at the bottom hides it again and the button becomes Show all (N). Later expand uses the cache. Searching the panel loads the full list once. Automatic titles from the first prompt are off until Settings → Advanced (Automatic session titles); manual rename and `rename_session` still work
- Copy button on code blocks, view-diff button for write tool blocks; an expanded tool block keeps the header truncated and shows the full command in the body (including the phone remote UI)
- Copy from agent replies: copy button under the reply, right-click "Copy" menu on selected text, optional auto-copy-on-selection setting
- A stopwatch pill marks slow tool calls (from 60 seconds, yellow/orange/red at 5/10/30 minutes)

![Chat with todo widget and tool calls](docs/screenshots/chat.png)

### Kanban

- Kanban boards in a right-rail panel as a task tree: board → columns → tasks with theme accents, counters and collapsible columns; drag a column by its header to reorder it; card modal with properties rail and activity feed
- Session status dots on cards (busy, waiting for answer, unread turn) survive session close until the card is opened; live board updates without manual refresh
- Card comments with images and clickable session/commit chips, agent comments show a role badge; agent tools for cards, columns and workflow — the agent picks tasks, moves them and reports via comments. Picking a task names the session after the card title and writes one session-link comment. Every kanban tool accepts an optional project folder so the agent can target another project's board; if that project has no boards, only creating a card makes a Default board
- Acceptance checklist on cards: the agent proposes 3–7 verifiable criteria, both agent and user can add and edit items, only the user marks them done
- `Blocked by` links between cards, including cards on another board or in another project, with a reverse view on the blocking card
- ask_question answers are recorded automatically into linked cards as a Q&A section in the card body
- Multiple workflows, one per column; new workflows are added from the board gear menu. Column text autosaves and the editor stays open until it is closed; an empty draft does not delete the saved workflow. The workflow modal exports every column as one markdown file (one heading per column) and imports it in one step: matching columns replace their text, a missing column is inserted after its left neighbor from the file, and columns not in the file stay. A line that looks like a heading is escaped so a round trip keeps it. An empty section deletes that workflow. A bad file changes nothing
- Copyable task and session links (card and session tab context menus) that render as clickable chips in the chat, card description and comments — a task chip opens the card, a session chip opens the session; in input fields tokens render as badges sized to the visible name (session names truncate at 20 characters), Backspace deletes a badge whole
- A card can open as its own tab with the full card editor, persisted across restarts; the card modal header has an expand icon that opens that tab and closes the modal; cards linked to the current session show as chips in the chat header
- Board themes (built-in + custom via Appearance manager, JSON import/export)
- Durable board storage: cross-process file locking, atomic writes, corrupt-file quarantine; boards live in `.piwright/kanban` and migrate from the old `.pi/kanban` location automatically

### Projects and backends

- Multiple projects in a sidebar, each with its own sessions, git repo and settings; drag to reorder projects
- Project and branch in the app header (IDE style): project switcher, branch popup, ahead/behind arrows with automatic fetch. Rename project or branch in a centered dialog; an empty name cancels and does not reset the project display name to the folder name
- Pi backends: native (Windows, Linux, macOS), WSL (Windows only) and SSH (per-project choice, auto-detection)
- Per-project settings in `<project>/.piwright/settings.json`
- **Per-project advanced feature overrides** (native and WSL projects): the project `⋯` menu → Settings → Advanced features turns each feature on or off for that project without changing the global defaults. Overrides are a sparse `advanced` object in `.piwright/settings.json`: a missing key follows the global value, a value equal to it drops the key, and "Sync with global" clears the set; SSH projects keep the global flags. A disabled feature hides its UI in that project and is not loaded for its sessions. Automatic session titles and session handoff are new toggles, off by default
- **SSH backend**: run pi on a remote Linux server over SSH (password, key + passphrase or ssh-agent) — remote projects with file browsing, git, terminal, kanban, attachments, checkpoints and commit-message generation over SFTP/exec; add projects via a remote directory browser, manage servers in Settings → SSH, including an optional working directory that replaces the login home for terminals
- Git worktree support: create, reuse and delete worktrees, sessions grouped under the project

### Git panel

- Status with color-coded files (modified / staged / untracked / deleted) grouped into a folder tree
- **Git Log dock**: PHPStorm-style branch graph with side branches shown by default, converging lanes, search by message or hash, branch filter. Base commits keep the lane color; the pushed part of a feature branch and the unpushed tail each get their own color (base is `origin/HEAD`, else `origin/main`, `origin/master`, `main`, or `master`)
- Commit context menu: cherry-pick, checkout revision, reset soft/mixed/hard, revert, edit commit message, squash, drop commit, interactive rebase from here, new branch/tag. Right-click a tag to rename or delete it locally; annotated tags keep their message; remotes are not touched
- Stage / unstage / commit, unified and split diffs; arrow keys step through the files of a commit diff
- Checkboxes for mass actions: stage, unstage, rollback or delete several files at once
- Right-click a file or folder row for a PHPStorm-style menu: diff, editor, stage/unstage, rollback, delete, add to `.gitignore`, file history in the Git Log dock, blame in its own tab, conflict resolution, copy path, reveal, chat context and deploy sync. A click on a selected row applies to the whole selection; a folder applies to its subtree
- Branch popup in IDE style: search, create, checkout, rename, delete, pin branches to the top; push/force-push and pull (rebase / merge / fast-forward) per branch with ahead/behind arrows
- **Resolve Conflicts dialog** after a failed pull/rebase/merge: Yours/Theirs per file, resolve with AI, Continue/Abort; rebase items in the branch submenu
- Repository selector for projects with nested or child-only repos — in the Git panel and the app header, persisted per project
- Push and force-push open a dialog listing the commits and the tags on those commits; tags are sent only when the checkbox is on (Ctrl+Shift+K opens the dialog for the current branch). With no upstream the list is only commits not already on origin, and an empty list still allows Push. When the branch has no new commits, the dialog lists local tags missing on the remote and can push only those. A Force push button (`--force-with-lease` only) sits next to Push when the branch has an upstream and the dialog was not already opened as force
- Amend mode for commits; Checkout Problem dialog when a checkout is blocked by local changes
- Open a file from a diff: F4, header button or Git Log file context menu
- Commit message generation with pi, on native, WSL and SSH projects

![Git Log dock with branch graph](docs/screenshots/git-log-dock.png)

### GitLab

- GitLab panel on the right rail, just after Git (tanuki icon). Off until Settings → Advanced → Enable GitLab; needs `glab` on the project backend, already logged in. PiWright stores no token or host — `glab` takes the host from the git remote. A native or WSL project can override the flag
- Lists open merge requests and pipelines for the selected repo. An MR opens in a center tab (title, description, author, branches, state, comments, Approve, Merge with squash and delete-source). Under the header, the latest pipeline is stage circles (color is the worst job in the stage; a click expands the names) plus every pipeline for that MR. The MR list shows the same circles without names; clicking a circle does not open the MR. Checkout and diff are a separate toggle, off by default: checkout stays in this repo (no worktree, no clean or stash) and each file opens in the diff view. Create MR is a modal; the title is filled once from the oldest commit on the source branch
- A pipeline opens in a center tab with jobs, a log snapshot, cancel, and artifact download. Retry and manual play sit on the job row (retry for success, failed, or canceled; play only for manual), not in the header. While a pipeline is still running, Merge becomes Set to auto-merge (it waits for the pipeline, including on GitLab before 17.11) with framed command output and a one-click cancel. Open MR and pipeline tabs refresh about once a minute
- Agent tools on new sessions while GitLab is on: list and view MRs, diff, checkout, approve, comment, create, and CI list, log, retry, cancel, trigger, and artifacts. Letting the agent merge is a third toggle, off by default; the Merge button does not depend on it. A session already running picks up the tools only after a restart
- Settings → Notifications: optional sounds when a watched pipeline finishes with success or failure

### Files and editor

- File browser with Monaco editor, soft wrap toggle
- "Show in folder" context menu item opens the file or folder in the system file manager
- Markdown files: Obsidian-style live preview — click a block to edit the source, everything else renders; Source toggle switches to plain text
- Drag a file or folder row into the prompt to insert its @path; drag&drop move of files and folders in the tree
- HTTP client for `.http` files (JetBrains format) with env files resolved relative to the .http file; Run waits until the file model exists. The whole file is parsed and the request is picked by `requestIndex`, `Authorization: Basic user pass` is sent base64-encoded, `< ./file` bodies are read from the project, the `@no-redirect` and `@timeout` tags work, `>`/`>>`/`>>!` write the response into a project file, and `{{$auth.token("id")}}` resolves OAuth2 tokens (password, client credentials, authorization code, refresh) from `Security.Auth`
- File tabs keep scroll position (and the editor view) when switching tabs or between Source and preview
- Find in project files (Ctrl+Shift+F) in a bottom dock: case, whole word, regex and a file mask. On WSL and SSH projects the search runs `grep` inside the project instead of walking the share. A hit opens the file on that line and flashes it for 2 seconds (in markdown live preview, the table row or list item, not the heading). A magnifier on the lower right rail reopens the same results; opening search closes the other bottom docks, and the other way around

![Markdown live preview in the file tab](docs/screenshots/files-markdown.png)

### Databases

- Per-project database connections (PostgreSQL, MySQL) with SSH tunnel support, managed from the Databases panel with a schema picker in the connection form
- Database tree in the right rail: tables and views per connection
- Table data tab: grid with pagination, sorting, filters and inline row editing with a pending-changes buffer
- SQL console tab with Monaco editor, results grid and query history

### Terminal

- Docked terminal at the bottom (ConPTY on Windows, Unix PTY elsewhere, native, WSL and SSH)
- Multiple tabs, renameable, restored after restart; cmd profile, copy selection to clipboard
- New-terminal profile menu lists saved SSH servers; picking one opens an SSH tab in the current project (the project's own server starts in the project directory, any other in that server's working directory or login home)

![Terminal dock](docs/screenshots/terminal.png)

### Deploy

- Remote host panel for SSH projects (PHPStorm Remote Host style): automatic SFTP deployment of changed files on save and on turn end, remote file tree, edit a remote file in an editor tab with save-upload
- Remote file operations: upload/download here, permissions, cut/copy/paste, compare with local
- Folder compare sync tab: one-sided/differing files grouped by folder, symlink resolution, apply in both directions
- Per-target sync exclusions (with sensible defaults), file transfer log dock panel

### Models, MCP and skills

- Manage pi providers and models (`models.json`) for all backends: add, edit, copy to any backend (native/WSL/SSH), raw models.json editor with validation
- Thinking level remembered per model and restored on switch
- xAI subscription limits shown in the status line when an xAI provider is active
- Model dropdown re-reads the pi model catalog when opened and after saving models
- MCP servers: user-level and per-project, enable/disable, exposure toggles, JSON import, live connection check
- Skills: user-level and per-project directories with toggles

### Notifications and remote access

- Sound notifications for completed turns, questions and errors (system sounds or custom wav), with a play button to preview the selected sound. When GitLab is enabled, the same settings can play a sound when a pipeline succeeds or fails
- Telegram bot notifications with per-event checkboxes and per-session toggle. The agent tool `notify_telegram` sends arbitrary text through that bot when a token and chat id are set; the session toggle and event checkboxes do not gate it. The tool answers `queued` at once and the text is prefixed like an event (`project · title:`). No token, no chat id, or empty text is an error and nothing is sent
- Remote control from a phone: built-in WebSocket bridge with PIN auth (static PIN option) serves the web UI — session list, chat with images, abort, dialog answers, session creation; kanban boards with card editing, comments and column loops on the phone; web UI follows the app language, failed server start retries with backoff

![Agent questions on the remote web UI](docs/screenshots/remote-question.png)

![Chat over the remote web UI](docs/screenshots/remote-chat.png)

### Interface

- Project tabs: sessions, files, diffs, kanban boards and task cards, MCP and skills open as tabs in a single window; MRU tab restore on close and Ctrl+Tab switcher, type icons per tab; tabs that have a path can copy the absolute path and, when it is inside the project, the relative path. Middle-click a tab header to close it (sessions, project tabs and terminal tabs), same as the close button; a click inside a rename field does nothing
- **Search Everywhere** overlay on double Shift
- Token usage statistics (File → Statistics): in/out/cached-read charts per day, month, year or custom range with project, model and metric filters, totals and stacked mode; shortcut icon in the app header. Nested subagent sessions count too; a child model appears under its own model name
- Resizable projects sidebar, new-session and new-worktree buttons in the tab bar, close buttons in panel headers. The projects panel has no chevron strip: the folder icon opens and closes it, and session counters sit under the icon when the count is above zero. On startup only the last open project stays expanded
- Left rail with Projects and Sessions-by-status panels: sessions grouped by status, collapsed groups keep their title with a colored count badge; settings button in the rail. Read rows have a close button; other groups do not. The status panel closes with the same minus as the projects panel
- Dark and light themes, adjustable chat font size
- Settings via Ctrl+, (File menu). On Windows and Linux the menu bar is hidden; accelerators stay and Alt does not bring the bar back. macOS keeps the menu bar
- English and Russian UI
- The system WebView2 menu shows only on text fields and links; panels keep their own context menus
- Configurable send key (Enter / Ctrl+Enter), Enter by default; model/thinking selector placement

![Kanban board as a project tab](docs/screenshots/kanban-board.png)

![Kanban card details](docs/screenshots/kanban-card.png)

## Requirements

- Windows 10/11, a modern Linux distribution, or macOS (Apple Silicon and Intel)
- Windows: Microsoft Edge WebView2 Runtime (the installer checks it and refuses to continue without it)
- Linux: WebKitGTK 4.1, `libssl`, `libayatana-appindicator3`, `librsvg2`; `cmake` and a C compiler for the build
- macOS: Xcode Command Line Tools
- Node.js ≥ 18 for the npm channel
- [pi CLI](https://github.com/earendil-works/pi): native (`irm https://pi.dev/install.ps1 | iex`) and/or inside WSL — selectable per project in settings

## Installation

### npm (Windows, Linux, macOS)

```sh
npm i -g piwright-server
piwright-server
```

The `piwright-server` package is a launcher: it ships the UI and pulls the binary for your platform from `@php-programmist/core-win32-x64`, `@php-programmist/core-linux-x64`, `@php-programmist/core-darwin-x64` or `@php-programmist/core-darwin-arm64`. `pi` is installed as a dependency of the launcher. The launcher always starts the headless server and prints the URL to open in a browser:

```
PiWright headless: http://127.0.0.1:7691/?s=<launch-secret>
```

### Desktop installers

Download the latest Windows installer (NSIS) or Linux `.deb` / `.AppImage` from [Releases](https://github.com/php-programmist/PiWright/releases/latest). The bare binary is published with a `-portable` suffix — it ships without an installer, shortcuts or an uninstall entry. macOS has no `.app` bundle — use the npm channel.

The app checks the update feed for new versions (configurable in Settings → Launch → Update feed URL) and shows a banner when a version is available; the download and install are manual.

## Building from source

```sh
# Windows
scripts\build.ps1      # Tauri build, NSIS bundle in %CARGO_TARGET_DIR%\release\bundle\nsis

# Linux / macOS
scripts/build.sh       # Tauri build, deb + AppImage in target/release/bundle
```

`scripts/build.ps1` sets `CARGO_TARGET_DIR` to `D:\pwr-td` (short path for the `aws-lc-sys` build) and prunes stale build artifacts first. Plain cargo works too:

```sh
cd ui && npm install && npm run build && cd ..
cargo build --release -p piwright-desktop --features custom-protocol
```

## Development

```sh
scripts\dev.ps1        # Tauri dev: builds the UI, serves it on 127.0.0.1:1420, opens the window
scripts\dev.sh         # same on Linux / macOS
```

```sh
cargo test -p piwright-core        # core test suites
cd ui && npx vitest run            # UI tests
cd ui && npx tsc --noEmit          # UI typecheck
```

npm packaging scripts: `scripts/pack-npm.ps1` / `scripts/pack-npm.sh` stage the launcher and platform packages into `tmp/npm-pack`; `scripts/pack-npm-test.ps1` publishes them to a local verdaccio and runs a smoke test; `scripts/parity-scenario.sh` installs both tarballs and runs the headless parity scenario.

## Settings

App settings live in the user data directory and are editable from the in-app settings window: backends, WSL distro, pi path, update feed, appearance, notifications, remote access.

- Windows: `%APPDATA%\PiWright`
- Linux: `$XDG_CONFIG_HOME/PiWright` or `~/.config/PiWright`
- macOS: `~/Library/Application Support/PiWright`

`PIWRIGHT_RUST_USER_DATA` overrides the directory. Secrets (Telegram token, SSH and database passwords) are stored as `dpapi:<base64>` on Windows and as `enc1:<base64>` (AES-256-GCM, key file mode 0600) elsewhere.

## Web mode (headless server)

The same binary runs without a window and serves the full UI to a browser:

```sh
piwright --headless --port 7691 --host 127.0.0.1 --user-data <dir>
```

Options: `--headless`, `--port` (default 7691), `--user-data` (defaults to the same directory the desktop app uses, so settings/projects/sessions are shared), `--host` (default `127.0.0.1`; only loopback addresses are accepted).

On start the server prints `PiWright headless: http://127.0.0.1:<port>/?s=<launch-secret>`; opening that URL sets an `HttpOnly; SameSite=Strict` cookie and loads the UI. Requests without the cookie get `401`.

### Security model

- **Launch secret**: a random secret is generated per launch and is required to log in. It is not the phone PIN.
- **Loopback only**: the headless server binds `127.0.0.1` (or another loopback address) and refuses a non-loopback `--host`. An authenticated browser gets full access to the host (file system, terminal, RPC), so only expose it through a tunnel you control.
- **Origin checks**: WebSocket upgrades with an `Origin` header are rejected unless it matches `Host` — CSRF and DNS-rebinding protection on top of `SameSite=Strict`.
- **Phone remote** (desktop app only): a separate listener with a 6-digit PIN (or the static PIN from Settings → Notifications → Remote), an `HttpOnly` cookie, a 30-second lockout after 5 failed attempts, and a 403 for a foreign `Origin`. The phone sees only sessions shared with it.

## Project structure

- `crates/piwright-core` — Rust core: pi RPC client and backends (native/WSL/SSH), sessions, settings, secrets, git, files, terminal, kanban, MCP, skills, GitLab, deploy, databases, HTTP client, stats, notifications, remote bridge, headless server
- `apps/desktop` — Tauri 2 shell: window, headless entry point, WebView2 check, NSIS installer hooks
- `ui` — React UI (Monaco, xterm, zustand stores) and the shared RPC contract
- `resources` — pi JS extensions installed into `~/.pi/agent/piwright`
- `npm` — the `piwright-server` launcher and the `@php-programmist/core-<platform>` packages
- `scripts` — build, dev, npm pack and parity scripts

## License

[MIT](LICENSE)
