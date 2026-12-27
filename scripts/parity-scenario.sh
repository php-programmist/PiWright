#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

work="tmp/parity-scenario"
dist="tmp/npm-pack/dist"

skip_build=0
skip_pack=0
check_only=0
port=""

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) skip_build=1; shift ;;
    --skip-pack) skip_pack=1; shift ;;
    --check-only) check_only=1; shift ;;
    --port) port="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

failures=()

check() {
  if [ "$1" = "1" ]; then
    echo "PASS $2"
  else
    echo "FAIL $2"
    failures+=("$2")
  fi
}

for tool in node npm curl; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 1; }
done

host_key="$(node -p "process.platform + '-' + process.arch")"
echo "platform: $host_key"

if [ "$skip_pack" -eq 0 ]; then
  if [ "$skip_build" -eq 1 ]; then
    "$root/scripts/pack-npm.sh" --skip-build
  else
    "$root/scripts/pack-npm.sh"
  fi
fi

shopt -s nullglob
main_tarballs=("$dist"/piwright-server-[0-9]*.tgz)
core_tarballs=("$dist"/php-programmist-core-"$host_key"-*.tgz)
shopt -u nullglob

if [ "${#main_tarballs[@]}" -eq 0 ]; then
  echo "no piwright-server tarball in $dist" >&2
  exit 1
fi
if [ "${#core_tarballs[@]}" -eq 0 ]; then
  echo "no php-programmist-core-$host_key tarball in $dist" >&2
  exit 1
fi

main_tarball="$(basename "${main_tarballs[0]}")"
core_tarball="$(basename "${core_tarballs[0]}")"

rm -rf "$work"
mkdir -p "$work/install"
printf '%s\n' '{"name":"piwright-parity","private":true,"version":"0.0.0"}' > "$work/install/package.json"
(cd "$work/install" && npm i --no-audit --no-fund "../../npm-pack/dist/$core_tarball" "../../npm-pack/dist/$main_tarball")

modules="$work/install/node_modules"
launcher="node_modules/piwright-server/bin/piwright.js"
binary_name="piwright-desktop"
pi_shim="$modules/.bin/pi"
if [ "$(node -p process.platform)" = "win32" ]; then
  binary_name="piwright-desktop.exe"
  pi_shim="$modules/.bin/pi.cmd"
fi

check "$([ -f "$modules/piwright-server/bin/piwright.js" ] && echo 1 || echo 0)" "launcher installed"
check "$([ -f "$modules/@php-programmist/core-$host_key/bin/$binary_name" ] && echo 1 || echo 0)" "platform binary installed"
check "$([ -d "$modules/@earendil-works/pi-coding-agent" ] && echo 1 || echo 0)" "pi dependency installed"
check "$([ -f "$pi_shim" ] && echo 1 || echo 0)" "pi bin shim installed"

if [ -z "$port" ]; then
  port="$(node -e "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
fi

log="$work/headless.log"
(cd "$work/install" && exec node "$launcher" --port "$port" --user-data ../user-data) > "$log" 2>&1 &
headless_pid=$!

cleanup() {
  if [ -n "${headless_pid:-}" ] && kill -0 "$headless_pid" 2>/dev/null; then
    kill "$headless_pid" 2>/dev/null || true
    wait "$headless_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT

secret=""
deadline=$((SECONDS + 40))
while [ "$SECONDS" -lt "$deadline" ]; do
  if [ -f "$log" ]; then
    secret="$(sed -n "s|^PiWright headless: http://127\.0\.0\.1:$port/?s=\([0-9a-f]*\)\$|\1|p" "$log" | head -n 1 || true)"
    [ -n "$secret" ] && break
  fi
  kill -0 "$headless_pid" 2>/dev/null || break
  sleep 0.5
done

check "$([ -n "$secret" ] && echo 1 || echo 0)" "headless url printed"
if [ -z "$secret" ]; then
  echo "--- headless log ---"
  cat "$log" || true
  echo "FAIL: ${#failures[@]} check(s) failed"
  exit 1
fi

base="http://127.0.0.1:$port"
cookie="pi_remote=$secret"

http_status() {
  curl -s -o "$work/last-body" -w '%{http_code}' "$@"
}

status="$(http_status "$base/")"
check "$([ "$status" = "401" ] && echo 1 || echo 0)" "GET / without cookie answers 401"

login_headers="$work/login.headers"
curl -s -o "$work/last-body" -D "$login_headers" "$base/?s=$secret"
check "$(grep -q '^HTTP/1.1 303' "$login_headers" && echo 1 || echo 0)" "secret url answers 303"
check "$(grep -qi "^Set-Cookie: $cookie" "$login_headers" && echo 1 || echo 0)" "secret url sets pi_remote cookie"

index_html="$(curl -s -b "$cookie" "$base/")"
check "$(printf '%s' "$index_html" | grep -q 'id="root"' && echo 1 || echo 0)" "SPA html served with cookie"

asset="$(printf '%s' "$index_html" | grep -o '/assets/[A-Za-z0-9._-]*\.js' | head -n 1 || true)"
if [ -n "$asset" ]; then
  content_type="$(curl -s -o "$work/last-body" -w '%{content_type}' -b "$cookie" "$base$asset")"
  check "$(printf '%s' "$content_type" | grep -q 'text/javascript' && echo 1 || echo 0)" "asset $asset served as javascript"
else
  check 0 "asset reference found in index.html"
fi

fallback="$(curl -s -b "$cookie" "$base/session/abc")"
check "$(printf '%s' "$fallback" | grep -q 'id="root"' && echo 1 || echo 0)" "SPA fallback for /session/abc"

missing_status="$(http_status -b "$cookie" "$base/assets/missing.js")"
check "$([ "$missing_status" = "404" ] && echo 1 || echo 0)" "missing asset answers 404"

ws_headers=(-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==')

ws_status="$(http_status --max-time 5 "${ws_headers[@]}" -H "Cookie: $cookie" -H "Origin: $base" "$base/rpc" || true)"
check "$([ "$ws_status" = "101" ] && echo 1 || echo 0)" "WS /rpc upgrades with cookie and Origin"

ws_anon="$(http_status --max-time 5 "${ws_headers[@]}" -H "Origin: $base" "$base/rpc" || true)"
check "$([ "$ws_anon" = "401" ] && echo 1 || echo 0)" "WS /rpc without cookie answers 401"

cat > "$work/install/ws-probe.cjs" <<'PROBE'
const WebSocket = require('ws');
const [url, cookie, origin] = process.argv.slice(2);
const ws = new WebSocket(url, { headers: { Cookie: cookie, Origin: origin } });
const timer = setTimeout(() => { console.error('timeout'); process.exit(1); }, 10000);
ws.on('message', (data) => {
  const frame = JSON.parse(data.toString());
  if (frame.t === 'hello') {
    ws.send(JSON.stringify({ t: 'invoke', id: 1, channel: 'ping', args: [] }));
    return;
  }
  if (frame.t === 'result' && frame.id === 1) {
    clearTimeout(timer);
    if (frame.value !== 'pong') {
      console.error('unexpected ping reply: ' + data);
      process.exit(1);
    }
    ws.close();
    console.log('ok');
    process.exit(0);
  }
});
ws.on('error', (err) => { clearTimeout(timer); console.error(err.message); process.exit(1); });
PROBE

if [ -d "$modules/ws" ]; then
  ws_out="$(cd "$work/install" && node ws-probe.cjs "ws://127.0.0.1:$port/rpc" "$cookie" "$base" 2>&1 || true)"
  check "$([ "$ws_out" = "ok" ] && echo 1 || echo 0)" "WS RPC hello and ping"
else
  echo "SKIP WS RPC hello and ping: ws package not installed"
fi

echo "SKIP phone PIN login: headless does not bind the phone remote (card c-4410eb47)"

if [ "${#failures[@]}" -gt 0 ]; then
  echo "FAIL: ${#failures[@]} check(s) failed"
  for failure in "${failures[@]}"; do
    echo "  - $failure"
  done
  exit 1
fi
echo "PASS: parity scenario checks"

if [ "$check_only" -eq 1 ]; then
  exit 0
fi

echo
echo "PiWright headless is running: $base/?s=$secret"
echo "Open the url in Safari (Chrome also works) and run the UI scenario:"
echo "  open project, pi session (native and SSH), edit a file, terminal, git, kanban, Telegram."
echo "Press Ctrl-C to stop."
wait "$headless_pid"
