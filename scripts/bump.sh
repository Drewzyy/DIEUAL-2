#!/usr/bin/env bash
# Usage: scripts/bump.sh 0.15.62 "PROGRESS line text"
set -euo pipefail
N=$1; O=$(node -p "require('./package.json').version")
sed -i "s/\"$O\"/\"$N\"/" package.json desktop/package.json desktop/src-tauri/tauri.conf.json extension/manifest.json
sed -i "0,/^version = \"$O\"/s//version = \"$N\"/" desktop/src-tauri/Cargo.toml
sed -i "0,/$O/s//$N/" desktop/src-tauri/Cargo.lock
[ -n "${2:-}" ] && echo "- $N: $2" >> PROGRESS.md
grep -l "\"$N\"" package.json desktop/package.json desktop/src-tauri/tauri.conf.json extension/manifest.json | wc -l | xargs -I{} echo "bumped $O -> $N in {}/4 json files"
