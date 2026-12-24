#!/usr/bin/env bash
# [INPUT]: 依赖 ditto 与 npm run electron:pack 产出的 dist/mac-arm64/Peer Dashboard.app
# [OUTPUT]: 通过临时暂存目录与备份回滚机制，将打包后的桌面应用原子替换安装至 /Applications/Peer Dashboard.app
# [POS]: dashboard/scripts 的 macOS 本机部署脚本，供版本升级与本地验收一键重装应用
# [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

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
