#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/bin/peer-bin}"
mkdir -p "$(dirname "$OUT")"
TMP_BIN="${OUT}.tmp.$$"
trap 'rm -f "$TMP_BIN"' EXIT

(cd "$ROOT" && go build -ldflags="-s -w" -o "$TMP_BIN" ./cmd/peer)
chmod +x "$TMP_BIN"

if [[ "$(uname -s)" == "Darwin" ]]; then
  xattr -c "$TMP_BIN" 2>/dev/null || true
  SIGN_ID="${PEER_SIGN_ID:-}"
  if [[ -z "$SIGN_ID" ]]; then
    SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null \
      | awk -F'"' '/"(Developer ID Application|Apple Development):/{print $2; exit}')"
  fi
  if [[ -n "$SIGN_ID" && "$SIGN_ID" != "-" ]]; then
    codesign --force --identifier "io.github.exposir.agent-peer" --sign "$SIGN_ID" "$TMP_BIN" 2>/dev/null \
      || codesign --force --identifier "io.github.exposir.agent-peer" --sign - "$TMP_BIN" 2>/dev/null || true
  else
    codesign --force --identifier "io.github.exposir.agent-peer" --sign - "$TMP_BIN" 2>/dev/null || true
  fi
fi

mv -f "$TMP_BIN" "$OUT"
echo "Built: $OUT ($(ls -lh "$OUT" | awk '{print $5}'))"
