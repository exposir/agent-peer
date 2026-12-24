#!/usr/bin/env bash
# [INPUT]: 依赖本机已安装的 peer-bin（~/.local/bin/peer-bin）或在缺失时调用 scripts/build.sh 自举编译
# [OUTPUT]: 解析符号链接真实路径并将全部 CLI 参数零开销 exec 转发至 peer-bin（含 --bin 自身路径注入）
# [POS]: scripts 的 CLI 薄垫片入口，作为用户 PATH 与 harness skills/peer 的统一可执行外壳
# [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

# peer：薄垫片，将调用直接委托给 Go 单二进制 peer-bin（repos/agent-peer）。
# 保持 main "$@"; exit $? 同一行：确保运行中脚本被原地改写时不受影响，且兼容 bash "$PEER_BIN" 调用。
main() {
  local self="$0" dir=""
  while [[ -L "$self" ]]; do
    dir="$(cd -P "$(dirname "$self")" 2>/dev/null && pwd)"
    self="$(readlink "$self")"
    [[ "$self" == /* ]] || self="$dir/$self"
  done
  local self_dir self_abs
  self_dir="$(cd -P "$(dirname "$self")" 2>/dev/null && pwd)"
  self_abs="$self_dir/$(basename "$self")"
  local bin="${PEER_GO_BIN:-}"
  [[ -n "$bin" && -x "$bin" ]] || bin="$(command -v peer-bin 2>/dev/null || true)"
  [[ -n "$bin" && -x "$bin" ]] || bin="$HOME/.local/bin/peer-bin"
  [[ -n "$bin" && -x "$bin" ]] || bin="$HOME/ai-home/repos/agent-peer/bin/peer-bin"
  # 跨机/Linux 容器首次运行：若本机已有 repos/agent-peer 源码与 go 工具链，自动一次性编译到 ~/.local/bin/peer-bin
  if [[ ! -x "$bin" ]] && command -v go >/dev/null 2>&1; then
    local repo="" cand
    for cand in "$self_dir/../../../../agent-peer" "$HOME/ai-home/repos/agent-peer"; do
      if [[ -f "$cand/go.mod" ]]; then repo="$(cd -P "$cand" 2>/dev/null && pwd)"; break; fi
    done
    if [[ -n "$repo" ]]; then
      local target="$HOME/.local/bin/peer-bin"
      mkdir -p "$HOME/.local/bin"
      if [[ -x "$repo/scripts/build.sh" ]]; then
        bash "$repo/scripts/build.sh" "$target" >&2 || true
      else
        local tmp="${target}.tmp.$$"
        (cd "$repo" && go build -ldflags="-s -w" -o "$tmp" ./cmd/peer) >&2 && mv -f "$tmp" "$target" || rm -f "$tmp"
      fi
      [[ -x "$target" ]] && bin="$target"
    fi
  fi
  if [[ ! -x "$bin" ]]; then
    echo "peer: 找不到 Go 单二进制 peer-bin（请在 repos/agent-peer 运行 bash scripts/build.sh ~/.local/bin/peer-bin）" >&2
    exit 1
  fi
  export PEER_BIN="${PEER_BIN:-$self_abs}"
  exec "$bin" "$@"
}
main "$@"; exit $?
