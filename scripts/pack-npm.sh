#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
npm_dir="$root/npm"
main_manifest="$npm_dir/piwright/package.json"

version=""
registry=""
skip_build=0

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --registry) registry="$2"; shift 2 ;;
    --skip-build) skip_build=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$version" ]; then
  version="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version)" "$main_manifest")"
fi

host_key="$(node -p "process.platform + '-' + process.arch")"

if [ "$skip_build" -eq 0 ]; then
  (cd "$root/ui" && npm run build)
  (cd "$root" && cargo build --release -p piwright-desktop --features custom-protocol)
fi

target_dir="${CARGO_TARGET_DIR:-$root/target}"
binary="$target_dir/release/piwright-desktop"
if [ ! -f "$binary" ]; then
  echo "release binary not found: $binary" >&2
  exit 1
fi

pack_root="$root/tmp/npm-pack"
stage="$pack_root/stage"
dist="$pack_root/dist"

rm -rf "$stage" "$dist"
mkdir -p "$stage/piwright/ui" "$dist"
cp "$main_manifest" "$stage/piwright/package.json"
cp -R "$npm_dir/piwright/bin" "$stage/piwright/bin"
cp -R "$root/ui/dist" "$stage/piwright/ui/dist"

readme_src="$npm_dir/piwright/README.md"
if [ ! -f "$readme_src" ]; then
  echo "missing $readme_src" >&2
  exit 1
fi
if ! grep -qx '## License' "$readme_src"; then
  echo "$readme_src has no License section" >&2
  exit 1
fi
notes="$(awk -v v="$version" '/^##[ \t]/ { if (found) exit; if (index($0, v) > 0) found = 1 } found { print }' "$root/CHANGELOG.md")"
if [ -z "$notes" ]; then
  echo "CHANGELOG.md has no section for $version" >&2
  exit 1
fi
notes_file="$pack_root/release-notes.md"
printf '%s\n' "$notes" | tail -n +2 | sed '/./,$!d' > "$notes_file"
awk -v version="$version" -v notesfile="$notes_file" '
  /^## License$/ {
    print "## Changes in " version
    print ""
    while ((getline line < notesfile) > 0) print line
    print ""
  }
  { print }
' "$readme_src" > "$stage/piwright/README.md"

core="core-$host_key"
mkdir -p "$stage/$core/bin"
cp "$npm_dir/$core/package.json" "$stage/$core/package.json"
cp "$npm_dir/$core/README.md" "$stage/$core/README.md"
cp "$binary" "$stage/$core/bin/piwright-desktop"

rewrite_version() {
  node -e '
const fs = require("fs");
const file = process.argv[1];
const version = process.argv[2];
const data = JSON.parse(fs.readFileSync(file, "utf8"));
data.version = version;
if (data.optionalDependencies) {
  for (const name of Object.keys(data.optionalDependencies)) data.optionalDependencies[name] = version;
}
fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
' "$1" "$version"
}

rewrite_version "$stage/piwright/package.json"
rewrite_version "$stage/$core/package.json"

for dir in "$stage/piwright" "$stage/$core"; do
  npm pack "$dir" --pack-destination "$dist"
done

shopt -s nullglob
tarballs=("$dist"/*.tgz)
shopt -u nullglob

if [ -n "$registry" ]; then
  for tarball in "${tarballs[@]}"; do
    npm publish "$tarball" --registry "$registry"
  done
fi

echo "tarballs:"
for tarball in "${tarballs[@]}"; do
  echo "  $tarball"
done
echo "packed only the host platform package ($core); other platforms come from the CI matrix (card c-757291f7)"
