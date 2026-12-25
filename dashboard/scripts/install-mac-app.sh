#!/usr/bin/env bash
# [INPUT]: 依赖 ditto、macOS codesign/security 与 npm run electron:pack 产出的 dist/mac-arm64/Peer Dashboard.app
# [OUTPUT]: 对 ASAR 桌面包执行开发者证书或 Ad-hoc 代码签名与严格验签，并经临时目录原子安装至 /Applications/Peer Dashboard.app
# [POS]: dashboard/scripts 的 macOS 本机部署脚本，供版本升级与本地验收一键签名重装应用
# [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT/dist/mac-arm64/Peer Dashboard.app"
ENTITLEMENTS="$ROOT/assets/entitlements.mac.plist"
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
xattr -cr "$STAGING" 2>/dev/null || true

SIGN_ID="${PEER_SIGN_ID:-}"
if [[ -z "$SIGN_ID" ]]; then
  SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null \
    | awk -F'"' '/"Developer ID Application:/{print $2; exit}')"
fi

if [[ -n "$SIGN_ID" && "$SIGN_ID" != "-" ]]; then
  codesign --force --deep --options runtime --entitlements "$ENTITLEMENTS" --sign "$SIGN_ID" "$STAGING" 2>/dev/null \
    || codesign --force --deep --sign - "$STAGING"
else
  # Local ad-hoc signing without Hardened Runtime must omit cs.* entitlements;
  # otherwise macOS AMFI terminates Electron 45 with SIGKILL (exit 137) on boot.
  codesign --force --deep --sign - "$STAGING"
fi

codesign --verify --deep --strict "$STAGING"

if [[ -e "$DEST" ]]; then
  mv "$DEST" "$BACKUP"
fi
mv "$STAGING" "$DEST"

if [[ -e "$BACKUP" ]]; then
  rm -rf "$BACKUP"
fi

trap - EXIT
echo "Installed & signed: $DEST"
