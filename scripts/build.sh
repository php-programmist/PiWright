#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/apps/desktop"
npx --yes @tauri-apps/cli@2 build
echo "bundle: $root/target/release/bundle"
