#!/usr/bin/env bash
# Thin shim delegating to the Go single binary `peer-bin` (github.com/exposir/agent-peer).
main() {
  local self="$0" dir=""
  while [[ -L "$self" ]]; do
    dir="$(cd -P "$(dirname "$self")" 2>/dev/null && pwd)"
    self="$(readlink "$self")"
    [[ "$self" == /* ]] || self="$dir/$self"
  done
  local self_abs
  self_abs="$(cd -P "$(dirname "$self")" 2>/dev/null && pwd)/$(basename "$self")"
  local bin="${PEER_GO_BIN:-}"
  [[ -n "$bin" && -x "$bin" ]] || bin="$(command -v peer-bin 2>/dev/null || true)"
  [[ -n "$bin" && -x "$bin" ]] || bin="$HOME/.local/bin/peer-bin"
  if [[ ! -x "$bin" ]]; then
    echo "peer: peer-bin not found (set PEER_GO_BIN or install to ~/.local/bin/peer-bin)" >&2
    exit 1
  fi
  export PEER_BIN="${PEER_BIN:-$self_abs}"
  exec "$bin" "$@"
}
main "$@"; exit $?
