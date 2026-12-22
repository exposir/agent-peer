#!/usr/bin/env bash
# 孤儿回收：假 agent 起子进程和孙进程，分别走正常结束 / 超时 / TERM / SIGKILL，断言没有存活的进程。
# 僵尸算已退出（容器 PID1 不回收，peer 管不了）。运行：bash tests/orphan.test.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
PEER="${PEER:-$HERE/../scripts/peer-shim.sh}"
T="$(mktemp -d)"; trap 'pkill -KILL -f "orphan-fake-$T" 2>/dev/null; rm -rf "$T"' EXIT
export PEER_HOME="$T/home" PEER_TIMEOUT=30 PEER_WAIT_STEP=1
export PEER_SCOPE= PEER_FROM=claude # 固定成「没有宿主」
BIN="$T/bin"; mkdir -p "$BIN" "$T/work"
export PATH="$BIN:$PATH" TAG="orphan-fake-$T"

# 跨平台建独立会话：Linux 用 setsid(1)，macOS 用 python3 os.setsid()
run_setsid() {
  if command -v setsid >/dev/null; then setsid "$@"
  else python3 -I -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' "$@"
  fi
}

# 每个假 agent：记下自己、一个子 shell、一个孙进程 sleep；FAKE_DETACH=1 再起一个自己 setsid 的进程；FAKE_CLOSE_FDS=1 再起一个关闭额外 FD 的子进程
fake_body='
echo "$$" >> "$PIDS"
( exec -a "$TAG-grand" sleep 60 & echo $! >> "$PIDS"; wait ) & echo $! >> "$PIDS"
[[ -z "${FAKE_DETACH:-}" ]] || { python3 -I -c "import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])" bash -c "exec -a $TAG-detached sleep 8" & sleep 0.2; pgrep -f "$TAG-detached" >> "$PIDS.detached"; }
[[ -z "${FAKE_CLOSE_FDS:-}" ]] || { python3 -I -c "import subprocess; p = subprocess.Popen([\"sleep\", \"60\"], close_fds=True); print(p.pid)" >> "$PIDS.closefds"; }
sleep "${FAKE_SLEEP:-0}"'
cat > "$BIN/codex" <<EOF
#!/usr/bin/env bash
$fake_body
msg="\${@: -1}"; sid="codex-0000-0000-0000-000000000001"
for a in "\$@"; do [[ "\$a" =~ ^[0-9a-f]{8}-[0-9a-f-]{8,}\$ && "\$a" != "\$msg" ]] && sid="\$a"; done
printf '{"type":"thread.started","thread_id":"%s"}\n' "\$sid"
printf '{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"ok"}}\n'
EOF
cat > "$BIN/qodercli" <<EOF
#!/usr/bin/env bash
$fake_body
echo "qoder 回答"
EOF
cat > "$BIN/dsh" <<EOF
#!/usr/bin/env bash
$fake_body
sid="session-dsh-orphan-1"
printf '{"type":"session","sessionId":"%s","cwd":"%s"}\n' "\$sid" "\$PWD"
printf '{"type":"final","sessionId":"%s","reason":{"kind":"completed"},"text":"dst ok"}\n' "\$sid"
EOF
cat > "$BIN/claude" <<EOF
#!/usr/bin/env bash
$fake_body
sid="c1a0de00-0000-0000-0000-000000000099"
prev=""
for a in "\$@"; do [[ "\$prev" == "--resume" ]] && sid="\$a"; prev="\$a"; done
printf '{"type":"result","session_id":"%s","is_error":false,"result":"claude ok"}\n' "\$sid"
EOF
cat > "$BIN/opencode" <<EOF
#!/usr/bin/env bash
echo "opencode \$*" >> "$T/oc.calls"
[[ "\$1 \$2" == "session export" ]] && exit 0
printf '{"type":"text","sessionID":"ses_1","part":{"messageID":"m","type":"text","text":"ok"}}\n'
EOF
chmod +x "$BIN"/*

pass=0 fail=0
expect() { if eval "$1"; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL: $2"; fi; }
live() { local s; s="$(ps -o stat= -p "$1" 2>/dev/null)"; [[ -n "$s" && "$s" != Z* ]]; }
none_live() { local p; for p in $(cat "$1" 2>/dev/null); do live "$p" && return 1; done; return 0; }
any_live() { ! none_live "$1"; }
settle() { sleep "${1:-1}"; }

for ag in claude codex qoder dst; do
  # 1. 正常结束：一轮返回 0 后，对方起的子进程和孙进程都不应存活
  export PIDS="$T/$ag-ok.pids"
  "$PEER" ask "$ag-ok" --agent $ag --cwd "$T/work" <<<"正常" >/dev/null 2>&1; rc=$?; settle
  expect '[[ $rc -eq 0 ]] && none_live "$PIDS"' "$ag 正常结束后不留子进程（rc=$rc）"

  # 2. 超时：退出 5，不留子进程（回归）
  export PIDS="$T/$ag-to.pids"
  FAKE_SLEEP=30 PEER_TIMEOUT=2 "$PEER" ask "$ag-to" --agent $ag --cwd "$T/work" <<<"慢" >/dev/null 2>&1; rc=$?; settle
  expect '[[ $rc -eq 5 ]] && none_live "$PIDS"' "$ag 超时后不留子进程（rc=$rc）"

  # 3. 只给 peer 主进程发 TERM：agent、子进程、孙进程都要收掉，锁释放
  export PIDS="$T/$ag-term.pids"
  FAKE_SLEEP=30 "$PEER" ask "$ag-term" --agent $ag --cwd "$T/work" <<<"被停" >/dev/null 2>&1 & pp=$!
  settle 2; kill -TERM $pp; wait $pp 2>/dev/null; settle
  expect 'none_live "$PIDS"' "$ag peer 收到 TERM 后不留 agent 和子进程"
  expect '[[ ! -e "$PEER_HOME/topics/$ag-term/lock" ]]' "$ag TERM 后释放话题锁"

  # 4. SIGKILL peer：残留暂时存在（被杀的进程做不了事）；下一轮接管锁前必须先收掉，不能两边同时续同一会话
  export PIDS="$T/$ag-kill.pids"
  "$PEER" ask "$ag-kill" --agent $ag --cwd "$T/work" <<<"建会话" >/dev/null 2>&1
  : > "$PIDS"
  FAKE_SLEEP=30 "$PEER" ask "$ag-kill" <<<"会被强杀" >/dev/null 2>&1 & pp=$!
  settle 2; kill -KILL $pp; wait $pp 2>/dev/null; settle
  expect 'any_live "$PIDS"' "$ag SIGKILL 后残留仍在（测试前提）"
  old="$(cat "$PIDS")"; echo "$old" > "$T/$ag-kill.old"; export PIDS="$T/$ag-kill2.pids"
  "$PEER" ask "$ag-kill" <<<"下一轮" >/dev/null 2>"$T/err"; rc=$?; settle
  expect '[[ $rc -eq 0 ]] && none_live "$T/$ag-kill.old"' "$ag 下一轮接管锁时收掉上一轮残留（rc=$rc）"
  expect 'grep -q "残留" "$T/err"' "$ag 接管时提示收掉了残留"
done

# 5. 接管只认本轮登记的会话：锁里记的会话号被不相干的进程占着（进程号复用），不能误杀
run_setsid bash -c "exec -a $TAG-bystander sleep 30" & settle 0.5
by="$(pgrep -f "$TAG-bystander")"
mkdir -p "$PEER_HOME/topics/reuse/lock"; echo 999999 > "$PEER_HOME/topics/reuse/lock/pid"
printf 'sid=%s\ntoken=not-this-one\n' "$by" > "$PEER_HOME/topics/reuse/lock/round"
export PIDS="$T/reuse.pids"
"$PEER" ask reuse --agent qoder --cwd "$T/work" <<<"接管" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 ]] && live "$by"' "会话号对不上口令时不误杀无关进程（rc=$rc）"
# 5b. 即便旧轮标记文件残留（无人持有该 FD），PGID 被无关进程复用时仍不能误杀，且清理残留标记文件
mkdir -p "$PEER_HOME/rounds" "$PEER_HOME/topics/reuse2/lock"
: > "$PEER_HOME/rounds/stale-empty-tok"
echo 999999 > "$PEER_HOME/topics/reuse2/lock/pid"
printf 'sid=%s\ntoken=stale-empty-tok\n' "$by" > "$PEER_HOME/topics/reuse2/lock/round"
export PIDS="$T/reuse2.pids"
"$PEER" ask reuse2 --agent qoder --cwd "$T/work" <<<"接管2" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 ]] && live "$by" && [[ ! -e "$PEER_HOME/rounds/stale-empty-tok" ]]' "空标记文件且 PGID 复用时不误杀并清理标记（rc=$rc）"
kill "$by" 2>/dev/null

# 5c. close_fds=True 的子进程（关掉额外 FD 但仍在同一进程组）：正常结束后同样被回收
export PIDS="$T/closefds.pids"
FAKE_CLOSE_FDS=1 "$PEER" ask closefds --agent qoder --cwd "$T/work" <<<"关FD子进程" >/dev/null 2>&1; rc=$?; settle
expect '[[ $rc -eq 0 && -s "$PIDS.closefds" ]] && none_live "$PIDS.closefds"' "close_fds=True 的子进程同样被回收（rc=$rc）"

# 6. 自己 setsid 的后代逃出会话：做不到回收，只记录现状
export PIDS="$T/detach.pids"
FAKE_DETACH=1 "$PEER" ask detach --agent qoder --cwd "$T/work" <<<"守护" >/dev/null 2>&1; settle
if any_live "$PIDS.detached"; then echo "INFO: 自己 setsid 的后代逃出回收（已知限制）"; else echo "INFO: 自己 setsid 的后代也被回收"; fi

# 7. opencode 续聊前查会话要带 --standalone，否则会拉起常驻的共享 service
"$PEER" ask oc1 --agent opencode --cwd "$T/work" <<<"一" >/dev/null 2>&1
"$PEER" ask oc1 <<<"二" >/dev/null 2>&1
expect 'grep -q "^opencode session export --standalone " "$T/oc.calls"' "opencode 查会话带 --standalone"

# 8. spawn 批量并发（claude + codex + dst）：正常结束、超时（--timeout 2 → rc=5）、顶层 TERM 均不留任何 agent/子孙进程或锁目录
export PIDS="$T/spawn-ok.pids"
PEER_SPAWN_STAGGER=0 "$PEER" spawn --scope SOR1 --mix dst:1,claude:1,codex:1 --cwd "$T/work" <<'EOF' >/dev/null 2>&1
@s1
正常1
@s2
正常2
@s3
正常3
EOF
rc=$?; settle
expect '[[ $rc -eq 0 ]] && none_live "$PIDS"' "spawn 正常结束后三端均不留子孙进程（rc=$rc）"

export PIDS="$T/spawn-to.pids"
FAKE_SLEEP=30 PEER_SPAWN_STAGGER=0 "$PEER" spawn --scope SOR2 --mix dst:1,claude:1,codex:1 --timeout 2 --cwd "$T/work" <<'EOF' >/dev/null 2>&1
@s1
慢1
@s2
慢2
@s3
慢3
EOF
rc=$?; settle
expect '[[ $rc -eq 5 ]] && none_live "$PIDS"' "spawn 全路超时退出 5 且不留子孙进程（rc=$rc）"

export PIDS="$T/spawn-term.pids"
FAKE_SLEEP=30 PEER_SPAWN_STAGGER=0 "$PEER" spawn --scope SOR3 --mix dst:1,claude:1,codex:1 --cwd "$T/work" <<'EOF' >/dev/null 2>&1 & sp_pid=$!
@s1
停1
@s2
停2
@s3
停3
EOF
settle 2; kill -TERM "$sp_pid"; wait "$sp_pid" 2>/dev/null; settle
expect 'none_live "$PIDS"' "spawn 收到 TERM 后三端 agent 与子孙进程全部回收"
expect '[[ -z "$(find "$PEER_HOME/topics" -name lock -type d 2>/dev/null)" ]]' "spawn 收到 TERM 退出后所有分支话题锁均已释放"

echo "passed=$pass failed=$fail"
[[ $fail -eq 0 ]]
