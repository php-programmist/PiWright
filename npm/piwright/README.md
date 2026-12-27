# piwright-server

Headless [PiWright](https://github.com/php-programmist/PiWright) — the workbench for the [pi coding agent](https://github.com/badlogic/pi-mono) in a browser. This package is a launcher: it ships the UI and starts the PiWright binary for your platform with `--headless`, serving the full UI and the WebSocket RPC on a loopback listener.

## Requirements

- Node.js >= 18
- The `pi` CLI installed on the machine (`~/.local/bin/pi` on Linux/macOS, `pi.cmd` on Windows) — the agent binary PiWright talks to

## Install

```sh
npm install -g piwright-server
```

Or run without installing:

```sh
npx piwright-server
```

The platform binary comes from `@php-programmist/core-<platform>` (`win32-x64`, `linux-x64`, `darwin-x64`, `darwin-arm64`), installed as an optional dependency. If the launcher reports the platform package as missing, reinstall without `--omit=optional`.

## Run

```sh
piwright-server
```

The launcher prints the URL with a per-launch secret:

```
PiWright headless: http://127.0.0.1:7691/?s=<launch-secret>
```

Open the URL in a browser — you get the full PiWright workbench (projects, sessions, chat, files, git, terminal).

### CLI flags

| Flag | Default | Description |
| --- | --- | --- |
| `--port` | `7691` | HTTP/WebSocket port |
| `--host` | `127.0.0.1` | Bind address; loopback only (`127.0.0.1`, `localhost`, `::1`) |
| `--user-data` | platform default | userData directory (settings, projects, sessions) |

The default userData directory matches the PiWright desktop app (`%APPDATA%\PiWright` on Windows, `$XDG_CONFIG_HOME/PiWright` on Linux, `~/Library/Application Support/PiWright` on macOS), so settings, projects and session history are shared with a desktop installation for the same user. `PIWRIGHT_RUST_USER_DATA` overrides it.

The phone remote is not started in headless mode.

## License

MIT
