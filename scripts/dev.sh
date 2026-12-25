#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

cd "$(dirname "$0")/../apps/desktop"
npx --yes @tauri-apps/cli@2 dev
