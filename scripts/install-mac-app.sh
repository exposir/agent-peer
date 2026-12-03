#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT/dist/mac-arm64/Peer Dashboard.app"
DEST="/Applications/Peer Dashboard.app"
STAGING="/Applications/.Peer Dashboard.app.installing.$$"
BACKUP="/Applications/.Peer Dashboard.app.previous.$$"

cleanup() {
  rm -rf "$STAGING"
}
trap cleanup EXIT

if [[ ! -d "$SOURCE" ]]; then
  echo "Packaged app not found; running npm run electron:pack..."
  (cd "$ROOT" && npm run electron:pack)
fi

if [[ ! -d "$SOURCE" ]]; then
  echo "Missing packaged app: $SOURCE" >&2
  exit 1
fi

ditto "$SOURCE" "$STAGING"

if [[ -e "$DEST" ]]; then
  mv "$DEST" "$BACKUP"
fi
mv "$STAGING" "$DEST"

if [[ -e "$BACKUP" ]]; then
  rm -rf "$BACKUP"
fi

trap - EXIT
echo "Installed: $DEST"
