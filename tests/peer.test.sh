#!/usr/bin/env bash
# peer 回归：用假的 codex / qodercli / opencode / pi 替身验证会话绑定、续聊参数、记录与异常退出码。
# 运行：bash tests/peer.test.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
PEER="${PEER:-$HERE/../scripts/peer-shim.sh}"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export PEER_HOME="$T/home" PEER_TIMEOUT=30
# 固定成「没有宿主」：测试本身可能跑在某个 agent 宿主里，宿主识别另有专门用例（38）
export PEER_SCOPE= PEER_FROM=claude
BIN="$T/bin"; mkdir -p "$BIN" "$T/work"
CALLS="$T/calls.log"; : > "$CALLS"

# 替身：记录参数；按 FAKE_MODE 模拟正常 / 额度 / 失败
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
echo "qodercli $*" >> "$CALLS"
[[ -z "${QODER_AGENT_SDK_ENTRYPOINT:-}" ]] || echo "qodercli-env QODER_AGENT_SDK_ENTRYPOINT=$QODER_AGENT_SDK_ENTRYPOINT" >> "$CALLS"
echo "qodercli-env QODER_ENABLE_CODE_MODE=${QODER_ENABLE_CODE_MODE-<unset>} msg=$2" >> "$CALLS"
[[ -z "${FAKE_CHILD:-}" ]] || { sleep 7 & echo $! > "$FAKE_CHILD"; }
sleep "${FAKE_SLEEP:-0}"
echo "qoder 回答：$2"
EOF
cat > "$BIN/opencode" <<'EOF'
#!/usr/bin/env bash
echo "opencode $* pwd=$PWD" >> "$CALLS"
if [[ "$1 $2" == "session export" ]]; then grep -qxF "${@: -1}" "$OC_SESSIONS" 2>/dev/null; exit; fi
msg="${@: -1}" sid="" prev=""
for a in "$@"; do [[ "$prev" == "-s" ]] && sid="$a"; prev="$a"; done
[[ -n "$sid" ]] || { sid="ses_fake0001"; echo "$sid" >> "$OC_SESSIONS"; }
case "${FAKE_MODE:-ok}" in
  quota) printf '{"type":"error","sessionID":"%s","error":{"message":"Rate limit exceeded, retry in 2h"}}\n' "$sid"; exit 1 ;;
  fail) printf '{"type":"error","sessionID":"%s","error":{"message":"boom"}}\n' "$sid"; exit 1 ;;
  # 工具抓回的网页里带额度字样（实测 opencode.ai/go 页面）：不是 opencode 自己的报错
  page*) printf '{"type":"tool_use","sessionID":"%s","part":{"messageID":"m0","type":"tool","tool":"shell","state":{"output":"Usage limits / rate limit / 429 Too Many Requests"}}}\n' "$sid" ;;
esac
# 带工具调用的一轮：中间消息的 text 不算回答，只取最后一条消息
printf '{"type":"text","sessionID":"%s","part":{"messageID":"m1","type":"text","text":"先看看"}}\n' "$sid"
printf '{"type":"tool_use","sessionID":"%s","part":{"messageID":"m1","type":"tool","tool":"shell"}}\n' "$sid"
printf '{"type":"text","sessionID":"%s","part":{"messageID":"m2","type":"text","text":"opencode 回答：%s"}}\n' "$sid" "$msg"
# 实测出现过：答完了、没有 error 事件，退出码却非 0
[[ "${FAKE_MODE:-}" != page_rc1 ]] || exit 1
EOF
# codex：exec / exec resume 输出 JSON 事件；会话号来自 thread.started.thread_id；FAKE_MODE=lost 返回别的 id
cat > "$BIN/codex" <<'EOF'
#!/usr/bin/env bash
echo "codex $*" >> "$CALLS"
[[ -z "${FAKE_CHILD:-}" ]] || { sleep 7 & echo $! > "$FAKE_CHILD"; }
sleep "${FAKE_SLEEP:-0}"
msg="${@: -1}"; sid=""; resume=0; model=""; prev=""
for a in "$@"; do
  [[ "$a" == "resume" ]] && resume=1
  [[ "$prev" == "-m" ]] && model="$a"
  [[ "$a" =~ ^[0-9a-f]{8}-[0-9a-f-]{8,}$ ]] && [[ "$a" != "$msg" ]] && sid="$a"
  prev="$a"
done
case "${FAKE_MODE:-ok}" in
  fail) echo '{"type":"error","message":"boom"}'; exit 1 ;;
  quota) echo '{"type":"error","message":"Error: model quota exhausted, refreshes in 4h 57m"}'; exit 1 ;;
  quota_sol)
    if [[ "$model" == "codex/gpt-6.2-sol" ]]; then
      echo '{"type":"error","message":"Error: 429 rate limit exceeded for codex/gpt-6.2-sol"}'; exit 1
    fi ;;
  quota_mid_sol)
    if [[ "$model" == "codex/gpt-6.2-sol" ]]; then
      printf '{"type":"thread.started","thread_id":"%s"}\n' "${sid:-01a2120a-1111-2222-3333-444455556666}"
      echo '{"type":"turn.failed","error":{"message":"Error: model quota exhausted mid-task"}}'; exit 1
    fi ;;
  limit_reached_sol)
    if [[ "$model" == "codex/gpt-6.2-sol" ]]; then
      echo '{"type":"turn.failed","error":{"message":"Usage limit reached for model"}}'; exit 1
    fi ;;
  quota_hang_sol)
    if [[ "$model" == "codex/gpt-6.2-sol" ]]; then
      printf '{"type":"thread.started","thread_id":"%s"}\n' "${sid:-01a2120a-2222-3333-4444-555566667777}"
      echo '{"type":"turn.started"}'
      echo '{"type":"error","message":"Reconnecting... 1/5 (exceeded retry limit, last status: 429 Too Many Requests)"}'
      sleep 30
      exit 1
    fi ;;
  transient_429_ok)
    sid="${sid:-01a2120a-3333-4444-5555-666677778888}"
    printf '{"type":"thread.started","thread_id":"%s"}\n' "$sid"
    echo '{"type":"turn.started"}'
    echo '{"type":"error","message":"Reconnecting... 1/5 (429 Too Many Requests)"}'
    sleep 0.3
    printf '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"codex 回答：%s"}}\n' "${msg//$'\n'/ }"
    echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}'
    exit 0 ;;
  quota_chain)
    if [[ "$model" == "codex/gpt-6.2-sol" ]]; then
      echo '{"type":"error","message":"Error: usage_limit_exceeded for primary"}'; exit 1
    elif [[ "$model" == "alt/backup-1" ]]; then
      echo '{"type":"turn.failed","error":{"message":"429 Too Many Requests on backup-1"}}'; exit 1
    fi ;;
  timeout_tool_429)
    printf '{"type":"thread.started","thread_id":"%s"}\n' "${sid:-01a2120a-4444-5555-6666-777788889999}"
    echo '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"rg 429 doc.txt","aggregated_output":"429- line from fetched PDF mentioning rate limit","exit_code":0,"status":"completed"}}'
    sleep 30
    exit 0 ;;
  lost) sid="ffffffff-0000-0000-0000-000000000000" ;;
esac
[[ -n "$sid" ]] || sid="codex-0000-0000-0000-000000000001"
echo "Reading additional input from stdin..."
printf '{"type":"thread.started","thread_id":"%s"}\n' "$sid"
printf '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"codex 回答：%s"}}\n' "${msg//$'\n'/ }"
EOF
# claude：-p 非交互 JSON；会话号取自 result.session_id；续聊 --resume；stderr 警告混在输出里不算失败
cat > "$BIN/claude" <<'EOF'
#!/usr/bin/env bash
echo "claude $*" >> "$CALLS"
[[ -z "${FAKE_CHILD:-}" ]] || { sleep 7 & echo $! > "$FAKE_CHILD"; }
sleep "${FAKE_SLEEP:-0}"
msg="${@: -1}"; sid="" prev=""
for a in "$@"; do
  [[ "$prev" == "--resume" ]] && sid="$a"
  prev="$a"
done
case "${FAKE_MODE:-ok}" in
  fail) echo "boom" >&2; exit 1 ;;
  quota) echo "Error: usage limit reached, resets in 2h" >&2; exit 1 ;;
  lost) sid="ffffffff-0000-0000-0000-000000000000" ;;
esac
[[ -n "$sid" ]] || sid="c1a0de00-0000-0000-0000-000000000001"
echo "[claude-code:warning] stderr noise" >&2
printf '{"type":"result","session_id":"%s","is_error":false,"result":"claude 回答：%s"}\n' "$sid" "${msg//$'\n'/ }"
EOF
# pi：JSON 事件流；会话号自己给（--session-id）。续聊前 peer 会先看 PI_SESSION_DIR 里有没有这个会话文件
cat > "$BIN/pi" <<'EOF'
#!/usr/bin/env bash
echo "pi $*" >> "$CALLS"
[[ -z "${FAKE_CHILD:-}" ]] || { sleep 7 & echo $! > "$FAKE_CHILD"; }
sleep "${FAKE_SLEEP:-0}"
msg="${@: -1}"; sid="" prev=""
for a in "$@"; do
  [[ "$prev" == "--session-id" || "$prev" == "--session" ]] && sid="$a"
  prev="$a"
done
case "${FAKE_MODE:-ok}" in
  fail) echo '{"type":"error","message":"boom"}'; exit 1 ;;
  quota) echo '{"type":"error","message":"Error: model quota exhausted, refreshes in 4h 57m"}'; exit 1 ;;
  echo_fail) printf 'user\n%s\n\n' "$msg"; echo '{"type":"error","message":"boom"}'; exit 1 ;;
  noisy_fail) echo "$ grep -n quota peer.sh"; echo "89:quota_line() { # 429 rate limit"; for i in $(seq 40); do echo "line $i"; done; echo '{"type":"error","message":"Error: Session interrupted: inactivity"}'; exit 3 ;;
esac
[[ -n "$sid" ]] || sid="pi-0000-0000-0000-000000000001"
[ -d "${PI_SESSION_DIR:-}" ] || { echo "no session dir"; exit 3; }
: > "$PI_SESSION_DIR/2026-01-01T00-00-00-000Z_$sid.jsonl"
printf '{"type":"session","id":"%s"}\n' "$sid"
printf '{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"%s"}]}}\n' "$msg"
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"pi 回答：%s"}]}}\n' "$msg"
EOF
# dsh（dst 底层引擎）：NDJSON 事件流；会话号由 dsh 生成（sessionId），续聊传 --session-id
cat > "$BIN/dsh" <<'EOF'
#!/usr/bin/env bash
echo "dsh $*" >> "$CALLS"
[[ -z "${FAKE_CHILD:-}" ]] || { sleep 7 & echo $! > "$FAKE_CHILD"; }
sleep "${FAKE_SLEEP:-0}"
msg="${@: -1}"; sid="" patch="" prev=""
for a in "$@"; do
  [[ "$prev" == "--session-id" ]] && sid="$a"
  [[ "$prev" == "--patch" ]] && patch="$a"
  prev="$a"
done
[[ -z "$patch" || ! -f "$patch" ]] || echo "dsh-patch $(tr '\n' ' ' < "$patch")" >> "$CALLS"
case "${FAKE_MODE:-ok}" in
  fail) printf '{"type":"error","message":"boom"}\n'; exit 1 ;;
  quota) printf '{"type":"final","sessionId":"%s","reason":{"kind":"error","error":{"message":"rate limit exceeded"}},"text":""}\n' "${sid:-session-dsh-0001}"; exit 1 ;;
esac
[[ -n "$sid" ]] || sid="session-dsh-0001"
printf '{"type":"session","sessionId":"%s","cwd":"%s"}\n' "$sid" "$PWD"
printf '{"type":"final","sessionId":"%s","reason":{"kind":"completed"},"text":"dst 回答：%s"}\n' "$sid" "${msg//$'\n'/ }"
EOF

chmod +x "$BIN"/*
export OC_SESSIONS="$T/oc_sessions" PI_SESSION_DIR="$T/pi_sessions"
mkdir -p "$T/pi_sessions"
export PATH="$BIN:$PATH" CALLS

pass=0; fail=0
ok() { pass=$((pass+1)); }
bad() { fail=$((fail+1)); echo "FAIL: $*"; }
expect() { if eval "$1"; then ok; else bad "$2"; fi; }
# 看门狗：挂死 5 秒后杀掉；不用 timeout，macOS 默认没有
watchdog() { perl -e 'alarm shift; exec @ARGV or die "$ARGV[0]: $!\n"' 5 "$@"; }

cd "$T/work"

# 1. pi：新话题需要 --agent；首轮新建会话并登记
"$PEER" ask t1 <<<"你好" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "新话题缺 --agent 应退出 1"
ans="$("$PEER" ask t1 --agent pi <<<"第一问" 2>/dev/null)"
expect '[[ "$ans" == "pi 回答：第一问" ]]' "pi 首轮回答：$ans"
pid1="$(sed -n "s/^session=//p" "$PEER_HOME/topics/t1/meta")"
expect '[[ "$pid1" =~ ^[0-9a-f-]{36}$ ]]' "pi 会话号登记：$pid1"
expect 'grep -q "^pi -p --mode json --session-id $pid1 第一问$" "$CALLS"' "pi 首轮参数"

# 2. 同话题续聊：带同一会话号；不传 --agent 也行
"$PEER" ask t1 <<<"第二问" >/dev/null 2>&1
expect 'grep -q "^pi -p --mode json --session $pid1 第二问$" "$CALLS"' "pi 续聊参数"
expect '[[ $(grep -c "^## .*claude → pi" "$PEER_HOME/topics/t1/transcript.md") -eq 2 ]]' "记录两轮提问"
expect 'grep -q "pi 回答：第二问" "$PEER_HOME/topics/t1/transcript.md"' "记录回答"
expect '[[ $(ls "$PEER_HOME/topics/t1/raw" | grep -c "\.log$") -eq 2 ]]' "每轮一份原始输出"

# 3. 话题绑定 agent，不能换
"$PEER" ask t1 --agent qoder <<<"x" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "改绑 agent 应退出 1"

# 4. 额度：退出 4，会话保留
"$PEER" ask t1 <<<"第三问" >/dev/null 2>"$T/err"; rc=$?
FAKE_MODE=quota "$PEER" ask t1 <<<"第四问" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 4 ]]' "额度应退出 4（实际 $rc）"
expect 'grep -q "quota exhausted" "$T/err"' "额度原文透出"
expect 'grep -q "会话 $pid1 已保留，恢复后用同一话题重发$" "$T/err"' "续聊额度提示带会话号且不重复"
expect 'grep -q "^session=$pid1$" "$PEER_HOME/topics/t1/meta"' "额度后会话保留"

# 4b. codex 首轮就额度：拿不到会话号也按额度退出 4，不登记会话
FAKE_MODE=quota "$PEER" ask tq --agent codex <<<"首轮" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 4 && ! -f "$PEER_HOME/topics/tq/meta" ]]' "codex 首轮额度应退出 4 且不登记会话（实际 $rc）"
expect 'grep -q "首轮没建成会话，恢复后用同一话题重发（仍需 --agent）$" "$T/err"' "首轮额度提示要说明仍需 --agent"
ans="$("$PEER" ask tq --agent codex <<<"恢复后" 2>/dev/null)"
expect '[[ "$ans" == "codex 回答：恢复后" ]]' "首轮额度后同话题重发成功：$ans"

# 5. 普通失败：退出 2
FAKE_MODE=fail "$PEER" ask t1 <<<"第五问" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 ]]' "调用失败应退出 2（实际 $rc）"
# 提示词里提到 429 / rate limit，对方回显提示词后普通失败：不能误判为额度
FAKE_MODE=echo_fail "$PEER" ask t1 <<<"请排查 429 rate limit 告警" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 ]]' "回显的提示词不应判为额度（实际 $rc）"
# 对方中途跑的命令输出里有 quota/429，最后因别的原因失败：不能误判为额度
FAKE_MODE=noisy_fail "$PEER" ask t1 <<<"审查额度处理代码" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 ]]' "命令输出里的 quota 不应判为额度（实际 $rc）"

mkdir -p "$T/repo"

# 7. qoder：首轮 --session-id，续聊 -r
"$PEER" ask t3 --agent qoder <<<"问 qd" >/dev/null 2>&1
qid="$(sed -n "s/^session=//p" "$PEER_HOME/topics/t3/meta")"
expect 'grep -q "^qodercli -p 问 qd --session-id $qid -w $T/work --dangerously-skip-permissions --max-output-tokens 64000$" "$CALLS"' "qoder 首轮参数"
"$PEER" ask t3 <<<"再问 qd" >/dev/null 2>&1
expect 'grep -q "^qodercli -p 再问 qd -r $qid -w $T/work --dangerously-skip-permissions --max-output-tokens 64000$" "$CALLS"' "qoder 续聊参数"
PEER_QODER_MAX_OUTPUT_TOKENS=32000 "$PEER" ask t3 <<<"三问 qd" >/dev/null 2>&1
expect 'grep -q "^qodercli -p 三问 qd -r $qid -w $T/work --dangerously-skip-permissions --max-output-tokens 32000$" "$CALLS"' "qoder 输出上限可由环境变量覆盖"
# 从 Qoder 桌面 App 派生的宿主会继承 QODER_AGENT_SDK_ENTRYPOINT，qodercli 见到它就以 sdk_worker_removed 退出
QODER_AGENT_SDK_ENTRYPOINT=sdk-ts "$PEER" ask t3 <<<"四问 qd" >/dev/null 2>&1
expect 'grep -q "^qodercli -p 四问 qd " "$CALLS" && ! grep -q "^qodercli-env QODER_AGENT_SDK_ENTRYPOINT" "$CALLS"' "qoder 不继承宿主的 SDK worker 入口变量"
# 非 zsh 宿主可能未设置 QODER_ENABLE_CODE_MODE，默认补 1，显式传 0 仍可覆盖
env -u QODER_ENABLE_CODE_MODE "$PEER" ask t3 <<<"五问 qd" >/dev/null 2>&1
expect 'grep -q "^qodercli-env QODER_ENABLE_CODE_MODE=1 msg=五问 qd$" "$CALLS"' "qoder 默认补 QODER_ENABLE_CODE_MODE=1"
QODER_ENABLE_CODE_MODE=0 "$PEER" ask t3 <<<"六问 qd" >/dev/null 2>&1
expect 'grep -q "^qodercli-env QODER_ENABLE_CODE_MODE=0 msg=六问 qd$" "$CALLS"' "qoder 允许显式关闭 QODER_ENABLE_CODE_MODE"

# 7b. dst（dsh headless）：首轮拿 sessionId，续聊传 --session-id，--model 走临时 --patch，别名 dsh/dsh-tui 归一化为 dst
ans="$("$PEER" ask t_dst --agent dsh <<<"首问 dst" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "dst 回答：首问 dst" && "$(sed -n "s/^agent=//p" "$PEER_HOME/topics/t_dst/meta")" == dst ]]' "dst 首轮正常返回且别名归一化为 dst（实际 rc=$rc）"
expect '[[ "$(sed -n "s/^session=//p" "$PEER_HOME/topics/t_dst/meta")" == session-dsh-0001 ]]' "dst 会话号取自 sessionId"
"$PEER" ask t_dst --model magpie:claude/claude-opus-5-5 <<<"再问 dst" >/dev/null 2>&1
expect 'grep -q "^dsh --profile headless --patch .* --json --permission-mode danger-full-access --approval-policy never --session-id session-dsh-0001 -- 再问 dst$" "$CALLS"' "dst 续聊传 --session-id 且 --model 生成临时 --patch"
expect 'grep -q "^dsh-patch .*\"provider\": \"magpie\".*\"model\": \"claude/claude-opus-5-5\"" "$CALLS"' "dst --patch 含 provider 与 model"
FAKE_MODE=fail "$PEER" ask t_dst <<<"失败 dst" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 ]]' "dst 调用失败应退出 2（实际 $rc）"
FAKE_MODE=quota "$PEER" ask t_dst <<<"限流 dst" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 4 ]]' "dst 额度/限流应退出 4（实际 $rc）"
rm -rf "$PEER_HOME/topics/t_dst"

# 8. adopt 已有会话后直接续聊
"$PEER" adopt t4 --agent qoder --session 01ffffff-0000-0000-0000-000000000000 >/dev/null
"$PEER" ask t4 <<<"接着聊" >/dev/null 2>&1
expect 'grep -q "^qodercli -p 接着聊 -r 01ffffff-0000-0000-0000-000000000000 " "$CALLS"' "adopt 后续聊用登记的会话"
"$PEER" adopt t4 --agent qoder --session x >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "重复 adopt 应退出 1"

# 9. 非法话题名、空消息
"$PEER" ask "a b" --agent pi <<<"x" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "非法话题名应退出 1"
"$PEER" ask t5 --agent pi <<<"   " >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "空消息应退出 1"

# 9b. 选项缺值不能挂死；已有话题上写错 agent 名也要退出 1
watchdog "$PEER" say pi --scope </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "say --scope 缺值应退出 1"
watchdog "$PEER" ask t1 --cwd </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "ask --cwd 缺值应退出 1"
watchdog "$PEER" adopt t9 --agent </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "adopt --agent 缺值应退出 1"
"$PEER" ask t1 --agent nobody <<<"x" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "已有话题上未知 agent 应退出 1"

# 10. list / show
expect '[[ $("$PEER" list | wc -l) -eq 4 ]]' "list 列出 4 个话题"
expect '"$PEER" show t3 | grep -q "qoder 回答：再问 qd"' "show 输出记录"

# 10c. claude（默认 agent）：-p 非交互 JSON，会话号取自 result.session_id，续聊 --resume
ans="$("$PEER" say claude --scope SC1 <<<"第一问 claude" 2>"$T/err")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "claude 回答：第一问 claude" ]]' "claude 首轮回答（实际 rc=$rc）"
expect '! grep -q "unbound variable" "$T/err"' "claude 新话题取名不报未绑定变量（$(cat "$T/err")）"
expect 'grep -q "^claude -p --output-format stream-json --verbose --dangerously-skip-permissions -- 第一问 claude$" "$CALLS"' "claude 首轮参数"
cid="$(sed -n "s/^session=//p" "$PEER_HOME/topics/$(cat "$PEER_HOME/current/SC1/claude")/meta")"
expect '[[ "$cid" == c1a0de00-0000-0000-0000-000000000001 ]]' "claude 会话号取自 result.session_id（$cid）"
"$PEER" say claude --scope SC1 <<<"第二问 claude" >/dev/null 2>&1
expect 'grep -q "^claude -p --output-format stream-json --verbose --dangerously-skip-permissions --resume $cid -- 第二问 claude$" "$CALLS"' "claude 续聊传 --resume"
# 别名归一化
"$PEER" ask tclaudea --agent claude-code <<<"别名" >/dev/null 2>&1
expect '[[ "$(sed -n "s/^agent=//p" "$PEER_HOME/topics/tclaudea/meta")" == claude ]]' "claude-code 别名归一化为 claude"
# 模型覆盖：--model 支持 model#effort；配置文件与 PEER_CLAUDE_MODEL 也生效
"$PEER" new claude --scope SC1b --model foo/bar#high <<<"模型覆盖" >/dev/null 2>&1
expect 'grep -q "^claude -p --output-format stream-json --verbose --dangerously-skip-permissions --model foo/bar --effort high -- 模型覆盖$" "$CALLS"' "claude --model 支持 model#effort"
printf 'claude_model = conf/claude#max\n' > "$PEER_HOME/config"
"$PEER" new claude --scope SC1c <<<"配置模型" >/dev/null 2>&1
expect 'grep -q "^claude -p --output-format stream-json --verbose --dangerously-skip-permissions --model conf/claude --effort max -- 配置模型$" "$CALLS"' "claude 用 peer 配置的模型"
rm -f "$PEER_HOME/config"
PEER_CLAUDE_MODEL=env/claude "$PEER" new claude --scope SC1d <<<"环境模型" >/dev/null 2>&1
expect 'grep -q "^claude -p --output-format stream-json --verbose --dangerously-skip-permissions --model env/claude -- 环境模型$" "$CALLS"' "PEER_CLAUDE_MODEL 覆盖配置"
# 失败、首轮额度与会话丢失
FAKE_MODE=fail "$PEER" ask tclaude --agent claude <<<"失败" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 ]]' "claude 调用失败退出 2（实际 $rc）"
FAKE_MODE=quota "$PEER" ask tclaudeq --agent claude <<<"限流" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 4 && ! -f "$PEER_HOME/topics/tclaudeq/meta" ]]' "claude 首轮额度退出 4 且不登记会话（实际 $rc）"
expect 'grep -q "首轮没建成会话" "$T/err"' "claude 首轮额度提示仍需 --agent"
ans="$("$PEER" ask tclaudeq --agent claude <<<"恢复后" 2>/dev/null)"
expect '[[ "$ans" == "claude 回答：恢复后" ]]' "claude 首轮额度后同话题重发成功"
FAKE_MODE=lost "$PEER" say claude --scope SC1 <<<"丢会话" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 && "$(sed -n "s/^session=//p" "$PEER_HOME/topics/$(cat "$PEER_HOME/current/SC1/claude")/meta")" == "$cid" ]]' "claude 续聊会话丢失按失败处理且不改会话号（实际 $rc）"
rm -rf "$PEER_HOME/topics/tclaude"
# - 开头消息自动插入 --
ans="$("$PEER" new claude --scope SC2 <<<"--not-a-flag" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "claude 回答：--not-a-flag" ]]' "claude - 开头消息正常返回（实际 rc=$rc）"
expect 'grep -q -- "^claude -p --output-format stream-json --verbose --dangerously-skip-permissions -- --not-a-flag$" "$CALLS"' "claude - 开头消息自动插入 --"

# 11. say：同作用域同 agent 一直接着当前话题；new 换新话题；换作用域（例如 /clear 后的新会话）重新开始
"$PEER" say qoder --scope S1 <<<"say 一" >/dev/null 2>&1
c1="$(cat "$PEER_HOME/current/S1/qoder")"
"$PEER" say qoder --scope S1 <<<"say 二" >/dev/null 2>&1
expect '[[ "$(cat "$PEER_HOME/current/S1/qoder")" == "$c1" ]]' "say 第二次仍是同一话题"
expect '[[ $(ls "$PEER_HOME/topics/$c1/raw" | grep -c "\.log$") -eq 2 ]]' "say 两轮落在同一话题"
q1="$(sed -n "s/^session=//p" "$PEER_HOME/topics/$c1/meta")"
expect 'grep -q "^qodercli -p say 二 -r $q1 " "$CALLS"' "say 第二次续聊同一会话"
sleep 1
"$PEER" new qoder --scope S1 <<<"new 一" >/dev/null 2>&1
c2="$(cat "$PEER_HOME/current/S1/qoder")"
expect '[[ -n "$c2" && "$c2" != "$c1" ]]' "new 换了新话题"
"$PEER" say qoder --scope S1 <<<"new 后 say" >/dev/null 2>&1
expect '[[ $(ls "$PEER_HOME/topics/$c2/raw" | grep -c "\.log$") -eq 2 ]]' "new 之后 say 接着新话题"
"$PEER" say qoder --scope S2 <<<"另一个会话" >/dev/null 2>&1
c3="$(cat "$PEER_HOME/current/S2/qoder")"
expect '[[ -n "$c3" && "$c3" != "$c2" && "$c3" != "$c1" ]]' "新作用域重新开话题"
"$PEER" say pi --scope S1 <<<"pi in S1" >/dev/null 2>&1
expect '[[ -f "$PEER_HOME/current/S1/pi" && "$(cat "$PEER_HOME/current/S1/qoder")" == "$c2" ]]' "不同 agent 各自有当前话题"
expect '"$PEER" current --scope S1 | grep -q "^qoder .*$c2"' "current 列出当前话题"
"$PEER" say qoder --scope "bad scope" <<<"x" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "非法作用域应退出 1"
# 作用域是 . / ..：不能把指针写到 current/ 或 PEER_HOME 根目录
for bad in .. .; do
  "$PEER" say --scope "$bad" <<<"x" >/dev/null 2>&1; rc=$?
  expect '[[ $rc -eq 1 ]] && ! ls -A "$PEER_HOME" "$PEER_HOME/current" | grep -qxE "\.last|\.topics|qoder"' "作用域 $bad：退出 1 且不写指针（实际 rc=$rc）"
done
"$PEER" say nobody --scope S1 <<<"x" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "未知 agent 应退出 1"
ans="$("$PEER" say codex --scope S1c <<<"你好" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：你好" && -f "$PEER_HOME/current/S1c/codex" ]]' "codex 可用（实际 rc=$rc）"
expect 'grep -q "^session=codex-" "$PEER_HOME/topics/$(cat "$PEER_HOME/current/S1c/codex")/meta"' "codex 会话号取自 thread_id"
# 续聊返回别的 thread_id：会话丢了，按失败处理且不改绑会话号
mkdir -p "$PEER_HOME/topics/toc/raw"; printf 'agent=codex\nsession=old-thread\ncwd=%s\n' "$T/work" > "$PEER_HOME/topics/toc/meta"
FAKE_MODE=lost "$PEER" ask toc <<<"旧话题" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 && "$(sed -n "s/^session=//p" "$PEER_HOME/topics/toc/meta")" == old-thread ]]' "codex 会话丢失按失败处理且不改会话号（实际 $rc）"
# 续聊时普通失败（没有 thread.started）：不能误报成会话丢失
FAKE_MODE=fail "$PEER" ask toc <<<"普通失败" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 ]] && ! grep -q "没有接上会话" "$(ls "$PEER_HOME"/topics/toc/raw/*.log | tail -1)"' "codex 续聊普通失败不应报会话丢失（实际 $rc）"
rm -rf "$PEER_HOME/topics/toc"

# 12. 省略 agent：按 claude → codex → qoder → dst → opencode → pi 取第一个装了的，不沿用上次的 agent
ans="$("$PEER" say --scope S3a <<<"没指定" 2>"$T/err")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "claude 回答：没指定" && -f "$PEER_HOME/current/S3a/claude" ]]' "首次省略 agent 按优先顺序用 claude（实际 rc=$rc）"
expect 'grep -q "按优先顺序用 claude" "$T/err" && [[ "$(cat "$PEER_HOME/current/S3a/.last")" == claude ]]' "省略 agent 时提示并记为最近 agent"
"$PEER" new --scope S3b <<<"没指定" >/dev/null 2>&1
expect '[[ -f "$PEER_HOME/current/S3b/claude" ]]' "new 首次省略 agent 也按优先顺序用 claude"
"$PEER" say claude --scope S3 <<<"先指定 claude" >/dev/null 2>&1
c4="$(cat "$PEER_HOME/current/S3/claude")"
"$PEER" say --scope S3 <<<"省略 agent" >/dev/null 2>&1
c6="$(cat "$PEER_HOME/current/S3/claude")"
expect '[[ "$c6" == "$c4" && $(ls "$PEER_HOME/topics/$c4/raw" | grep -c "\.log$") -eq 2 ]]' "省略 agent 接 claude 的当前话题（首位）"
"$PEER" say qoder --scope S3 <<<"切到 qoder" >/dev/null 2>&1
c5="$(cat "$PEER_HOME/current/S3/qoder")"
"$PEER" say --scope S3 <<<"再省略" >/dev/null 2>&1
expect '[[ $(ls "$PEER_HOME/topics/$c5/raw" | grep -c "\.log$") -eq 1 && $(ls "$PEER_HOME/topics/$c4/raw" | grep -c "\.log$") -eq 3 ]]' "上次是 qoder 也按优先顺序回 claude，不接 qoder"
sleep 1
"$PEER" new --scope S3 <<<"new 省略 agent" >/dev/null 2>&1
expect '[[ "$(cat "$PEER_HOME/current/S3/claude")" != "$c6" && "$(cat "$PEER_HOME/current/S3/qoder")" == "$c5" ]]' "new 省略 agent 只换 claude 的话题"
expect '"$PEER" current --scope S3 | grep -q "^最近使用：claude$"' "current 标出最近使用的 agent"
# 优先顺序：前面的 agent 没装时继续往后退，靠前的优先
# 对每个 want，只装 want 及其全部后继；want 必须胜出，否则说明顺序被改动
order=(claude codex qoder dst opencode pi)
for i in "${!order[@]}"; do
  want="${order[$i]}"
  B4="$T/bin4-$want"; mkdir -p "$B4"
  for ((j=i; j<${#order[@]}; j++)); do
    a="${order[$j]}"; cli="$a"
    [[ "$a" == qoder ]] && cli=qodercli
    [[ "$a" == dst ]] && cli=dsh
    cp "$BIN/$cli" "$B4/"
  done
  ans="$(PATH="$B4:/usr/bin:/bin" "$PEER" say --scope "S3d-$want" 2>/dev/null <<<"退一级")"; rc=$?
  expect '[[ $rc -eq 0 && "$ans" == "'"$want"' 回答：退一级" && -f "$PEER_HOME/current/S3d-'"$want"'/'"$want"'" ]]' "前序 agent 没装时按顺序落到 ${want}（实际 rc=$rc）"
done
# 上面的循环只装 want 及其后继，相邻两个 agent 互换位置时两边都仍能胜出，测不出顺序。
# 这里只装 claude 和 codex：两个都可用，必须选靠前的 claude
B4="$T/bin4-clcodex"; mkdir -p "$B4"; cp "$BIN/claude" "$BIN/codex" "$B4/"
ans="$(PATH="$B4:/usr/bin:/bin" "$PEER" say --scope S3e-cl <<<"两个都在" 2>"$T/err")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "claude 回答：两个都在" ]] && grep -q "按优先顺序用 claude" "$T/err"' "claude 与 codex 同时可用时选 claude（实际 rc=$rc）"
# 这里只装 qoder 和 dst：两个都可用，必须选靠前的 qoder
B4="$T/bin4-qddst"; mkdir -p "$B4"; cp "$BIN/qodercli" "$BIN/dsh" "$B4/"
ans="$(PATH="$B4:/usr/bin:/bin" "$PEER" say --scope S3e-qd 2>"$T/err" <<<"两个都在")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "qoder 回答：两个都在" ]] && grep -q "按优先顺序用 qoder" "$T/err"' "qoder 与 dst 同时可用时选 qoder（实际 rc=$rc）"
# 这里只装 dst 和 opencode：两个都可用，必须选靠前的 dst
B4="$T/bin4-dstoc"; mkdir -p "$B4"; cp "$BIN/dsh" "$BIN/opencode" "$B4/"
ans="$(PATH="$B4:/usr/bin:/bin" "$PEER" say --scope S3e-dst 2>"$T/err" <<<"两个都在")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "dst 回答：两个都在" ]] && grep -q "按优先顺序用 dst" "$T/err"' "dst 与 opencode 同时可用时选 dst（实际 rc=$rc）"
# 这里只装 opencode 和 pi：两个都可用，必须选靠前的 opencode
B4="$T/bin4-ocpi"; mkdir -p "$B4"; cp "$BIN/opencode" "$BIN/pi" "$B4/"
ans="$(PATH="$B4:/usr/bin:/bin" "$PEER" say --scope S3e 2>"$T/err" <<<"两个都在")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "opencode 回答：两个都在" ]] && grep -q "按优先顺序用 opencode" "$T/err"' "opencode 与 pi 同时可用时选 opencode（实际 rc=$rc）"

# 13. status：列出本作用域建过的全部话题（含被 new 替换的），带会话号，当前话题打标，摘录对话
st="$("$PEER" status --scope S1)"
s1="$(sed -n "s/^session=//p" "$PEER_HOME/topics/$c1/meta")"
s2="$(sed -n "s/^session=//p" "$PEER_HOME/topics/$c2/meta")"
expect 'grep -q "^# $c1$" <<<"$st" && grep -q "^# $c2 \[当前\]$" <<<"$st"' "status 列出旧话题和当前话题并只给当前打标"
expect 'grep -q "会话=$s1 " <<<"$st" && grep -q "会话=$s2 " <<<"$st"' "status 带各话题会话号"
expect 'grep -q "say 一" <<<"$st" && grep -q "new 后 say" <<<"$st"' "status 摘录对话内容"
expect '! grep -q "$c3" <<<"$st"' "status 不混入其他作用域的话题"
expect '"$PEER" status --scope S9 | grep -q "没用过"' "空作用域给提示"
seq 1 300 | "$PEER" say qoder --scope S4 >/dev/null 2>&1
st4="$("$PEER" status --scope S4)"
expect 'grep -q "省略 .* 行" <<<"$st4" && grep -q "^> 1$" <<<"$st4" && ! grep -q "^> 150$" <<<"$st4"' "长记录保留头尾、省略中间"
expect '! grep -q "省略" <<<"$st"' "短记录不截断"
# 只有当前话题指针、没有 .topics 的作用域（status 上线前建的）：也要列出，不能报没用过
mkdir -p "$PEER_HOME/current/S5"; echo "$c2" > "$PEER_HOME/current/S5/qoder"
expect '"$PEER" status --scope S5 | grep -q "^# $c2 \[当前\]$"' "只有当前指针的作用域也列出话题"
# 首轮就失败、没建成会话的话题不显示；全都没建成时给空作用域提示，不能空输出
FAKE_MODE=fail "$PEER" say codex --scope S6 <<<"x" >/dev/null 2>&1
expect '"$PEER" status --scope S6 | grep -q "没用过"' "只有失败话题的作用域给空作用域提示"

# 14. 参数不合法的 say / new 不能动当前话题指针和最近 agent
"$PEER" say qoder --scope S7 <<<"先聊" >/dev/null 2>&1
c7="$(cat "$PEER_HOME/current/S7/qoder")"
sleep 1
"$PEER" new qoder --scope S7 --cwd "$T/nope" <<<"换话题" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 1 && "$(cat "$PEER_HOME/current/S7/qoder")" == "$c7" ]]' "new 的 --cwd 不存在：退出 1 且当前话题不变（实际 rc=$rc）"
"$PEER" new qoder --scope S7 <<<"   " >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 1 && "$(cat "$PEER_HOME/current/S7/qoder")" == "$c7" ]]' "new 空消息：退出 1 且当前话题不变（实际 rc=$rc）"
"$PEER" say pi --scope S7 </dev/null >/dev/null 2>&1
expect '[[ "$(cat "$PEER_HOME/current/S7/.last")" == qoder && ! -f "$PEER_HOME/current/S7/pi" ]]' "失败的 say 不改最近 agent、不建话题指针"

# 15. 同一话题上一轮没结束：第二条直接退出 3，不另开会话、不覆盖会话号
FAKE_SLEEP=3 "$PEER" say qoder --scope S8 <<<"慢的一轮" >/dev/null 2>&1 & bg=$!
for _ in $(seq 50); do c8="$(cat "$PEER_HOME/current/S8/qoder" 2>/dev/null)"; [[ -n "$c8" && -d "$PEER_HOME/topics/$c8/lock" ]] && break; sleep 0.1; done
"$PEER" say qoder --scope S8 <<<"抢跑" >/dev/null 2>&1; rc=$?
wait $bg
expect '[[ $rc -eq 3 ]]' "同话题并发应退出 3（实际 $rc）"
expect '[[ $(ls "$PEER_HOME/topics/$c8/raw" | grep -c "\.log$") -eq 1 ]]' "并发的第二条不落轮次"
expect '! grep -q "^qodercli -p 抢跑" "$CALLS"' "并发的第二条不调用 agent"
expect '[[ ! -e "$PEER_HOME/topics/$c8/lock" ]]' "正常结束后释放锁"
# 上一轮被强杀留下的锁：持有进程已不在，就接管
dead="$(bash -c 'echo $$')"
mkdir "$PEER_HOME/topics/$c8/lock"; echo "$dead" > "$PEER_HOME/topics/$c8/lock/pid"
"$PEER" say qoder --scope S8 <<<"接着聊" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 && ! -e "$PEER_HOME/topics/$c8/lock" ]]' "持有进程已退出的锁可接管，用完释放（实际 $rc）"
# 持有进程是僵尸（被强杀后没人回收）：同样接管
zp="$(bash -c 'sleep 0.1 & echo $!; exec sleep 3 >/dev/null' & )"; sleep 0.5
mkdir "$PEER_HOME/topics/$c8/lock"; echo "$zp" > "$PEER_HOME/topics/$c8/lock/pid"
"$PEER" say qoder --scope S8 <<<"僵尸锁" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 && ! -e "$PEER_HOME/topics/$c8/lock" ]]' "持有进程是僵尸的锁可接管（实际 $rc，$(ps -o stat= -p "$zp")）"
# 锁里没有 pid：刚建的（1 分钟内）当作有人持有，退出 3；超过 1 分钟当残留接管
mkdir "$PEER_HOME/topics/$c8/lock"
"$PEER" say qoder --scope S8 <<<"新锁" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 3 ]]' "无 pid 的新锁应退出 3（实际 $rc）"
perl -e '$t = time - 120; utime $t, $t, shift' "$PEER_HOME/topics/$c8/lock"
"$PEER" say qoder --scope S8 <<<"旧锁" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 && ! -e "$PEER_HOME/topics/$c8/lock" ]]' "无 pid 超过 1 分钟的锁可接管（实际 $rc）"
# 运行中脚本被原地改写（同一 inode，例如编辑器保存）：正在跑的这一轮仍正常结束，退出 0
cp "$PEER" "$T/peer-live.sh"
FAKE_SLEEP=2 bash "$T/peer-live.sh" ask tlive --agent qoder <<<"慢" >/dev/null 2>"$T/err-live" & bg=$!
sleep 0.5
{ echo "# 改写"; cat "$PEER"; } > "$T/peer-live.sh"
wait $bg; rc=$?
expect '[[ $rc -eq 0 ]] && ! grep -q "syntax error" "$T/err-live"' "运行中脚本被改写不应影响本轮（实际 $rc）"
# ask 新话题时工作目录不存在：不留下空话题目录
"$PEER" ask t10 --agent pi --cwd "$T/nope" <<<"x" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 1 && ! -e "$PEER_HOME/topics/t10" ]]' "新话题 --cwd 不存在：退出 1 且不留空目录（实际 $rc）"

# 15b. 消息正文写成引用块：正文里的 # / ## 标题不能冒充话题分隔或轮次标题，代码块原样保留
"$PEER" say qoder --scope S10 >/dev/null 2>&1 <<'MSG'
# 一、诊断
## 小节

```bash
# 注释行
echo ok
```
MSG
c10="$(cat "$PEER_HOME/current/S10/qoder")"; tr10="$PEER_HOME/topics/$c10/transcript.md"
expect '[[ $(grep -c "^## " "$tr10") -eq 2 && $(grep -c "^# " "$tr10") -eq 0 ]]' "transcript 里只有轮次标题是行首 #"
expect 'grep -qx "> # 注释行" "$tr10" && grep -qx ">" "$tr10" && grep -qx "> \`\`\`bash" "$tr10"' "正文逐行加 > 前缀，空行为 >，代码块原样"
expect '[[ $("$PEER" status --scope S10 | grep -c "^# ") -eq 1 ]]' "status 只有一个话题标题"

# 16. 数据目录：默认 ~/.peer；只有旧目录 ~/.agent-peer 时首次运行整体改名，旧路径留软链
H="$T/h"; mkdir -p "$H/.agent-peer/topics/old"; echo "agent=qoder" > "$H/.agent-peer/topics/old/meta"
expect '[[ "$(env -u PEER_HOME HOME="$H" "$PEER" home)" == "$H/.peer" ]]' "默认数据目录是 ~/.peer"
expect '[[ -f "$H/.peer/topics/old/meta" && -L "$H/.agent-peer" && "$(cd "$H/.agent-peer" && pwd -P)" == "$(cd "$H/.peer" && pwd -P)" ]]' "旧目录迁入 ~/.peer，旧路径软链过去"
env -u PEER_HOME HOME="$H" "$PEER" home >/dev/null
expect '[[ -f "$H/.peer/topics/old/meta" && -L "$H/.agent-peer" ]]' "迁移后再次运行不动数据"
H2="$T/h2"; mkdir -p "$H2/.agent-peer"
expect '[[ "$(env HOME="$H2" PEER_HOME="$T/custom" "$PEER" home)" == "$T/custom" && -d "$H2/.agent-peer" && ! -e "$H2/.peer" ]]' "显式 PEER_HOME 时不迁移"

# 17. attach：会话号变了（压缩/续接后作用域换了），把原话题接回新作用域，之后 say 接着原会话聊
"$PEER" attach "$c1" --scope S17 2>"$T/err"; rc=$?
expect '[[ $rc -eq 0 && "$(cat "$PEER_HOME/current/S17/qoder")" == "$c1" && "$(cat "$PEER_HOME/current/S17/.last")" == qoder ]]' "attach 设为新作用域的当前话题与最近 agent（实际 rc=$rc）"
expect 'grep -q "已接回话题 $c1" "$T/err"' "attach 提示已接回"
n1=$(ls "$PEER_HOME/topics/$c1/raw" | grep -c "\.log$")
"$PEER" say qoder --scope S17 <<<"接回后再问" >/dev/null 2>&1
expect '[[ $(ls "$PEER_HOME/topics/$c1/raw" | grep -c "\.log$") -eq $((n1 + 1)) && "$(cat "$PEER_HOME/current/S17/qoder")" == "$c1" ]]' "attach 后 say 落在原话题"
"$PEER" attach "$c1" --scope S17 2>/dev/null
expect '[[ $(grep -cxF "$c1" "$PEER_HOME/current/S17/.topics") -eq 1 ]]' "重复 attach 不重复登记话题"
"$PEER" attach no-such-topic --scope S18 2>/dev/null; rc=$?
expect '[[ $rc -eq 1 && ! -d "$PEER_HOME/current/S18" ]]' "attach 不存在的话题：退出 1 且不建指针（实际 rc=$rc）"
# 非法话题名：不能读到 topics/ 之外，也不能写进指针；. / .. 也算非法
mkdir -p "$PEER_HOME/evil"; echo "agent=qoder" > "$PEER_HOME/evil/meta"; echo "agent=qoder" > "$PEER_HOME/meta"
for bad in ../evil .. "a b"; do
  "$PEER" attach "$bad" --scope S18b 2>/dev/null; rc=$?
  expect '[[ $rc -eq 1 && ! -d "$PEER_HOME/current/S18b" ]]' "attach 非法话题名 $bad：退出 1 且不建指针（实际 rc=$rc）"
done
rm -rf "$PEER_HOME/evil" "$PEER_HOME/meta"
# codex 话题可以接回（codex 已重新支持）
mkdir -p "$PEER_HOME/topics/toc2/raw"; printf 'agent=codex\nsession=old\ncwd=%s\n' "$T/work" > "$PEER_HOME/topics/toc2/meta"
"$PEER" attach toc2 --scope S18c 2>/dev/null; rc=$?
expect '[[ $rc -eq 0 && "$(cat "$PEER_HOME/current/S18c/codex")" == toc2 ]]' "attach codex 话题：接回成功（实际 rc=$rc）"
rm -rf "$PEER_HOME/topics/toc2"

# 18. 超时：退出 5 并说明不要从头重发；对方起的子进程一并清理，不留孤儿占端口
FAKE_SLEEP=30 FAKE_CHILD="$T/child.pid" PEER_TIMEOUT=2 "$PEER" ask t18 --agent qoder <<<"慢任务" >/dev/null 2>"$T/err"; rc=$?
sleep 0.3
expect '[[ $rc -eq 5 ]] && grep -q "被中断" "$T/err" && grep -q "不要从头重发" "$T/err"' "超时应退出 5 并提示续做（实际 $rc）"
expect '! kill -0 "$(cat "$T/child.pid")" 2>/dev/null || [[ "$(ps -o stat= -p "$(cat "$T/child.pid")")" == Z* ]]' "超时后对方起的子进程被清理"
expect '[[ ! -e "$PEER_HOME/topics/t18/lock" ]]' "超时后释放锁"

# 19. running：列出进行中的轮次、已运行时长和对方起的子进程；结束后不再列出；--scope 只看本作用域
FAKE_SLEEP=3 FAKE_CHILD="$T/child19.pid" PEER_TIMEOUT=77 "$PEER" say qoder --scope S19 <<<"跑一会" >/dev/null 2>&1 & bg=$!
for _ in $(seq 50); do c19="$(cat "$PEER_HOME/current/S19/qoder" 2>/dev/null)"; [[ -n "$c19" && -f "$PEER_HOME/topics/$c19/lock/pid" && -s "$T/child19.pid" ]] && break; sleep 0.1; done
r="$("$PEER" running)"
expect 'grep -q "^# $c19$" <<<"$r" && grep -q "已运行=.*超时 77 秒" <<<"$r"' "running 列出进行中的话题，超时取本轮实际值"
expect 'grep -q "sleep 7" <<<"$r" && ! grep -q "qodercli -p" <<<"$r"' "running 列出子进程、不列 agent 本体"
# codex / pi 本体同样不能算子进程：命令名从 agent_cli 派生，不能只写死 qodercli 和 opencode
for ag in codex pi; do
  FAKE_SLEEP=3 FAKE_CHILD="$T/child19-$ag.pid" "$PEER" say "$ag" --scope "S19$ag" <<<"跑一会" >/dev/null 2>&1 & bg=$!
  for _ in $(seq 50); do [[ -s "$T/child19-$ag.pid" ]] && break; sleep 0.1; done
  ra="$("$PEER" running --scope "S19$ag")"
  expect 'grep -q "sleep 7" <<<"$ra" && ! grep -qE "(^| )$ag( |$)" <<<"$(grep -A20 "子进程" <<<"$ra")"' "running 不把 $ag 本体列为子进程"
  wait $bg
done
expect '! "$PEER" running --scope S1 | grep -q "$c19"' "running --scope 只看本作用域"
wait $bg
expect '"$PEER" running --scope S19 | grep -q "没有正在进行"' "轮次结束后 running 不再列出"

# 20. show 给 agent 名或不给：取作用域里的当前话题。agent 名不靠白名单枚举，claude/codex/pi 一样能用
expect '"$PEER" show qoder --scope S1 | head -1 | grep -q "^# ${c2}（"' "show agent 取该 agent 的当前话题"
expect '"$PEER" show claude --scope S3 | head -1 | grep -q "^# $(cat "$PEER_HOME/current/S3/claude")（"' "show claude 取该 agent 的当前话题"
expect '"$PEER" show pi --scope S1 | head -1 | grep -q "^# $(cat "$PEER_HOME/current/S1/pi")（"' "show pi 取该 agent 的当前话题"
expect '"$PEER" show --scope S3 --tail 3 | head -1 | grep -q "^# $(cat "$PEER_HOME/current/S3/claude")（"' "show 不给参数取最近 agent 的当前话题"
# 话题名和数据目录撞名时按话题处理：S3 里 claude 也有当前话题，能区分两种解释
"$PEER" ask claude --agent qoder <<<"同名话题" >/dev/null 2>&1
expect '"$PEER" show claude --scope S3 2>/dev/null | head -1 | grep -q "^# claude（qoder "' "show 参数是存在的话题名时优先当话题"
"$PEER" show pi --scope S2 >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "agent 在作用域里没有当前话题应退出 1"
"$PEER" show no-such-topic --scope S2 >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "既不是话题也不是 agent 名应退出 1"

# 21. 命令行没装：显式指定没装退出 1、不写指针；省略 agent 时按优先顺序退到下一个；一个都没装才退出 1
B2="$T/bin2"; mkdir -p "$B2"; cp "$BIN/qodercli" "$B2/"
ans="$(PATH="$B2:/usr/bin:/bin" "$PEER" say --scope S21 2>"$T/err" <<<"只剩 qoder")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "qoder 回答：只剩 qoder" && -f "$PEER_HOME/current/S21/qoder" ]]' "省略 agent 时按顺序落到已装的 qoder（实际 rc=$rc）"
B5="$T/bin5"; mkdir -p "$B5"
PATH="$B5:/usr/bin:/bin" "$PEER" say --scope S21e <<<"一个都没装" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 1 && ! -d "$PEER_HOME/current/S21e" ]] && grep -q "没有可用的 agent 命令行" "$T/err"' "一个 agent 都没装：退出 1 且不写指针（实际 rc=$rc）"
n="$(ls "$PEER_HOME/topics" | wc -l)"
PATH="$B5:/usr/bin:/bin" "$PEER" say qoder --scope S21f <<<"显式 qoder" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 1 && ! -d "$PEER_HOME/current/S21f" && $(ls "$PEER_HOME/topics" | wc -l) -eq $n ]]' "显式 qoder 没装同样退出 1，不建话题（实际 rc=$rc）"
PATH="$B5:/usr/bin:/bin" "$PEER" ask t21 --agent qoder <<<"ask 没装" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 1 && ! -e "$PEER_HOME/topics/t21" ]]' "ask 没装时退出 1，不登记会话（实际 rc=$rc）"
# 上次用的是 pi、但环境里只有 qoder：省略 agent 按顺序落到 qoder，pi 话题不动
"$PEER" say pi --scope S21b <<<"先用 pi" >/dev/null 2>&1
ca="$(cat "$PEER_HOME/current/S21b/pi")"
B3="$T/bin3"; mkdir -p "$B3"; cp "$BIN/qodercli" "$B3/"
ans="$(PATH="$B3:/usr/bin:/bin" "$PEER" say --scope S21b 2>"$T/err" <<<"只剩 qoder")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "qoder 回答：只剩 qoder" && "$(cat "$PEER_HOME/current/S21b/pi")" == "$ca" && -f "$PEER_HOME/current/S21b/qoder" ]]' "只有 qoder 时省略 agent 落到 qoder，pi 话题不动（实际 rc=$rc）"

# 新话题名带 agent 当前模型：qoder 取 model.name 并规整；读不到设置就不带；已有话题名不变
HM="$T/hm"; mkdir -p "$HM/.qoder"
echo '{"model":{"name":"dfmodel"}}' > "$HM/.qoder/settings.json"
HOME="$HM" "$PEER" say qoder --scope S22 <<<"带模型" >/dev/null 2>&1
expect '[[ "$(cat "$PEER_HOME/current/S22/qoder")" =~ ^qoder-dfmodel-[0-9]{8}-[0-9]{6}(-[0-9]+)?$ ]]' "qoder 新话题名带 model.name（实际 $(cat "$PEER_HOME/current/S22/qoder")）"
c22="$(cat "$PEER_HOME/current/S22/qoder")"
echo '{"model":{"name":"gmodel"}}' > "$HM/.qoder/settings.json"
HOME="$HM" "$PEER" say qoder --scope S22 <<<"换了模型接着聊" >/dev/null 2>&1
expect '[[ "$(cat "$PEER_HOME/current/S22/qoder")" == "$c22" ]]' "换模型后续聊仍用原话题名"
mkdir -p "$T/hm2"; HOME="$T/hm2" "$PEER" say qoder --scope S23 <<<"无设置" >/dev/null 2>&1
expect '[[ "$(cat "$PEER_HOME/current/S23/qoder")" =~ ^qoder-[0-9]{8}-[0-9]{6}(-[0-9]+)?$ ]]' "读不到设置时退回 agent-时间（实际 $(cat "$PEER_HOME/current/S23/qoder")）"

# 30. --wait：上一轮没结束时排队，结束后发出；不加 --wait 仍退出 3；排队超时退出 3
"$PEER" say qoder --scope S30 <<<"主一" >/dev/null 2>&1
m30="$(cat "$PEER_HOME/current/S30/qoder")"
FAKE_SLEEP=3 "$PEER" say qoder --scope S30 <<<"主慢" >/dev/null 2>&1 & p30=$!
sleep 1
"$PEER" say qoder --scope S30 <<<"插队" >/dev/null 2>&1; expect '[[ $? -eq 3 ]]' "不加 --wait 撞上进行中的轮次应退出 3"
PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" say qoder --scope S30 --wait <<<"等不及" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 3 ]] && grep -q "排队超过 1 秒" "$T/err"' "排队超时应退出 3（实际 $rc）"
PEER_WAIT_STEP=1 "$PEER" say qoder --scope S30 --wait <<<"排队" >/dev/null 2>"$T/err"; rc=$?
wait $p30
expect '[[ $rc -eq 0 ]] && grep -q "排队等待" "$T/err" && grep -q "排队结束" "$T/err"' "--wait 排队后成功（实际 $rc）"
expect '[[ $(ls "$PEER_HOME/topics/$m30/raw" | grep -c "\.log$") -eq 3 ]]' "排队的消息落在同一主话题（主一、主慢、排队）"
expect '! grep -q "等不及\|插队" "$PEER_HOME/topics/$m30/transcript.md"' "被拒和排队超时的消息不写记录"

# 31. fork：分出新会话分支，不改当前话题，首轮带主话题摘录与任务
q30="$(sed -n 's/^session=//p' "$PEER_HOME/topics/$m30/meta")"
"$PEER" fork --scope S30 --name map <<<"画分支地图" >/dev/null 2>"$T/err"; rc=$?
b31="$m30.b1-map"
expect '[[ $rc -eq 0 && -f "$PEER_HOME/topics/$b31/meta" ]]' "fork 建出分支话题 ${b31}（实际 $rc）"
expect '[[ "$(cat "$PEER_HOME/current/S30/qoder")" == "$m30" ]]' "fork 不改当前话题"
expect '[[ "$(cat "$PEER_HOME/topics/$b31/parent")" == "$m30" ]] && grep -qxF "$b31" "$PEER_HOME/topics/$m30/branches"' "分支与主话题互相登记"
bq="$(sed -n 's/^session=//p' "$PEER_HOME/topics/$b31/meta")"
expect '[[ -n "$bq" && "$bq" != "$q30" ]]' "分支是新会话"
expect 'grep -q "\[并行分支\].*$m30" "$PEER_HOME/topics/$b31/transcript.md" && grep -q "^> 主一$" "$PEER_HOME/topics/$b31/transcript.md" && grep -q "^> 画分支地图$" "$PEER_HOME/topics/$b31/transcript.md"' "分支首轮带主话题摘录和任务"
expect 'grep -qxF "$b31" "$PEER_HOME/current/S30/.topics"' "分支登记进作用域，status/running 可见"
"$PEER" fork --scope S30 --from "$b31" --name sub <<<"嵌套子分支" >/dev/null 2>&1; expect '[[ $? -eq 0 && -f "$PEER_HOME/topics/${b31}.b1-sub/meta" ]]' "允许有限深度嵌套分支（depth=2）"
PEER_MAX_DEPTH=2 "$PEER" fork --scope S30 --from "${b31}.b1-sub" --name tooDeep <<<"超深" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "超过 PEER_MAX_DEPTH 上限时 fork 应退出 1"
"$PEER" fork --scope S30 --name "bad name" <<<"x" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "非法分支标签应退出 1"
# 31a. 无主话题冷启动并发 fork：自动建单一共享 fork-* 锚点，不污染 current/<scope>/<agent>
"$PEER" fork qoder --scope S31none --name coldA <<<"冷启动并行A" >/dev/null 2>"$T/e31a" & p31a=$!
"$PEER" fork qoder --scope S31none --name coldB <<<"冷启动并行B" >/dev/null 2>"$T/e31b" & p31b=$!
wait "$p31a"; r31a=$?; wait "$p31b"; r31b=$?
anc31="$(cat "$PEER_HOME/current/S31none/.anchor" 2>/dev/null)"
expect '[[ $r31a -eq 0 && $r31b -eq 0 && "$anc31" == fork-* && "$(sed -n "s/^session=//p" "$PEER_HOME/topics/$anc31/meta")" == "anchor" ]]' "无主话题并发 fork 自动建单一 fork-* 锚点（rc=$r31a/$r31b anc=$anc31）"
expect '[[ ! -f "$PEER_HOME/current/S31none/qoder" && $(wc -l < "$PEER_HOME/topics/$anc31/branches") -eq 2 ]]' "冷启动并发 fork 两路均挂同一锚点且不污染 current/qoder"
"$PEER" ask "$b31" <<<"分支追问" >/dev/null 2>&1
expect 'grep -q "^qodercli -p 分支追问 -r $bq " "$CALLS"' "分支续聊用分支自己的会话"
# 31b. fork 中文截断不得劈开多字节 UTF-8 字符
PEER_FORK_CHARS=5 "$PEER" fork --scope S30 --name utf8 <<<"验证中文截断" >/dev/null 2>"$T/err"; rc=$?
b31u="$m30.b2-utf8"
expect '[[ $rc -eq 0 && -f "$PEER_HOME/topics/$b31u/transcript.md" ]] && python3 -c "import sys; open(sys.argv[1],\"rb\").read().decode(\"utf-8\")" "$PEER_HOME/topics/$b31u/transcript.md"' "fork 按字符截断中文保持合法 UTF-8（实际 $rc）"

# 32. merge：把任务和最终回答发回主话题会话；主话题忙时排队；不能重复合并
"$PEER" merge "$m30" --scope S30 </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "主话题不是分支，merge 应退出 1"
FAKE_SLEEP=2 "$PEER" say qoder --scope S30 <<<"主又在忙" >/dev/null 2>&1 & p32=$!
sleep 1
PEER_WAIT_STEP=1 "$PEER" merge "$b31" --scope S30 <<<"核对：数字无误" >"$T/out" 2>"$T/err"; rc=$?
wait $p32
expect '[[ $rc -eq 0 && -f "$PEER_HOME/topics/$b31/merged" ]]' "merge 成功并标记（实际 $rc）"
expect 'grep -q "排队等待" "$T/err"' "主话题忙时 merge 排队"
expect 'sed -n "/^qodercli -p \[分支合并\]/,\$p" "$CALLS" | grep -q -- "-r $q30 -w "' "合并消息发到主话题会话"
expect 'grep -q "^> 画分支地图$" <(sed -n "/\[分支合并\]/,\$p" "$PEER_HOME/topics/$m30/transcript.md") && grep -q "^> qoder 回答：分支追问$" <(sed -n "/\[分支合并\]/,\$p" "$PEER_HOME/topics/$m30/transcript.md") && grep -q "^> 核对：数字无误$" "$PEER_HOME/topics/$m30/transcript.md"' "合并消息带分支任务、分支最后回答和核对意见"
expect '! grep -q "^> qoder 回答：\[并行分支\]" <(sed -n "/\[分支合并\]/,/^## .* · qoder\$/p" "$PEER_HOME/topics/$m30/transcript.md")' "只带最后一轮回答，不带首轮"
"$PEER" merge "$b31" --scope S30 </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "重复合并应退出 1"
expect '"$PEER" status --scope S30 | grep -q "^# $b31 \[分支←$m30，已合并"' "status 标出分支与合并状态"
expect '! "$PEER" status --scope S30 | grep -q "^编排计划："' "没有计划文件时 status 不显示计划"
echo "# plan" > "$PEER_HOME/topics/$m30/plan.md"
expect '"$PEER" status --scope S30 | grep -qxF "编排计划：$PEER_HOME/topics/$m30/plan.md"' "主话题有计划文件时 status 给出路径"

# 33. 同一 git 工作树并行时提醒
git init -q "$T/repo" && mkdir -p "$T/repo/sub"
"$PEER" say qoder --scope S33 --cwd "$T/repo" <<<"主" >/dev/null 2>&1
FAKE_SLEEP=3 "$PEER" say qoder --scope S33 <<<"主忙" >/dev/null 2>&1 & p33=$!
sleep 1
"$PEER" fork --scope S33 --cwd "$T/repo/sub" <<<"同仓库分支" >/dev/null 2>"$T/err"
wait $p33
expect 'grep -q "同一个 git 工作树" "$T/err"' "同一 git 工作树并行时提醒"

# 34. 并发上限：作用域里同时跑的轮次满了，fork 排队等空位；排队超时退出 3
"$PEER" say qoder --scope S34 <<<"主" >/dev/null 2>&1
m34="$(cat "$PEER_HOME/current/S34/qoder")"
FAKE_SLEEP=5 "$PEER" say qoder --scope S34 <<<"主忙" >/dev/null 2>&1 & p34=$!
sleep 1
PEER_MAX_PARALLEL=1 PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" fork --scope S34 --name full <<<"满了" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 3 ]] && grep -q "上限 1" "$T/err" && grep -q "没有空位" "$T/err"' "并发满且排队超时应退出 3（实际 $rc）"
expect '[[ ! -e "$PEER_HOME/topics/$m34.b1-full" ]] && ! grep -q "b1-full" "$PEER_HOME/current/S34/.topics"' "排队失败的分支不留目录和登记"
PEER_MAX_PARALLEL=1 PEER_WAIT_STEP=1 "$PEER" fork --scope S34 --name later <<<"等空位" >/dev/null 2>"$T/err"; rc=$?
wait $p34
expect '[[ $rc -eq 0 ]] && grep -q "排队等空位" "$T/err" && [[ -f "$PEER_HOME/topics/$m34.b1-later/meta" ]]' "并发满时 fork 排队，空出后发出（实际 $rc）"
expect '[[ ! -e "$PEER_HOME/topics/$m34.b1-later/lock" && ! -e "$PEER_HOME/current/S34/.admit" ]]' "分支结束后释放话题锁和名额登记锁"
"$PEER" running --scope S34 | grep -q "^并发：0/32"; expect '[[ $? -eq 0 ]]' "running 显示并发占用"

# 35. 独占资源：--uses 的资源全局只给一轮；被占就排队，超时退出 3；结束后释放
"$PEER" say qoder --scope S35a <<<"a" >/dev/null 2>&1; "$PEER" say qoder --scope S35b <<<"b" >/dev/null 2>&1
FAKE_SLEEP=3 "$PEER" say qoder --scope S35a --uses phone <<<"用手机" >/dev/null 2>&1 & p35=$!
sleep 1
expect '"$PEER" running --scope S35a | grep -q "^独占资源 phone：话题 .* 占用"' "running 显示独占资源占用"
PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" say qoder --scope S35b --uses phone,deploy <<<"也要手机" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 3 ]] && grep -q "独占资源 phone 被占用" "$T/err"' "独占资源被占、排队超时应退出 3（实际 $rc）"
expect '! grep -q "也要手机" "$PEER_HOME/topics/$(cat "$PEER_HOME/current/S35b/qoder")/transcript.md"' "没拿到资源的消息不写记录"
PEER_WAIT_STEP=1 "$PEER" say qoder --scope S35b --uses phone <<<"排队用手机" >/dev/null 2>"$T/err"; rc=$?
wait $p35
expect '[[ $rc -eq 0 ]] && grep -q "独占资源 phone 排队结束" "$T/err"' "独占资源释放后排队者拿到（实际 $rc）"
expect '[[ ! -e "$PEER_HOME/res/phone" && ! -e "$PEER_HOME/res/deploy" ]]' "结束后释放独占资源"
"$PEER" say qoder --scope S35b --uses "Phone!" <<<"x" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "非法资源名应退出 1"

# 35c. 并发上限覆盖全部轮次：say / ask --scope / merge 都占名额、满了排队，不只 fork
"$PEER" say qoder --scope SC1 <<<"主" >/dev/null 2>&1
FAKE_SLEEP=4 "$PEER" say qoder --scope SC1 <<<"主忙" >/dev/null 2>&1 & pc1=$!
sleep 1
PEER_MAX_PARALLEL=1 PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" say codex --scope SC1 <<<"say 满额" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 3 ]] && grep -q "上限 1" "$T/err" && grep -q "没有空位" "$T/err"' "say 遇到满额排队，超时退出 3（实际 $rc）"
expect '[[ ! -e "$PEER_HOME/current/SC1/codex" ]]' "say 排队失败不建出会话且不污染当前指针"
PEER_MAX_PARALLEL=1 PEER_WAIT_STEP=1 "$PEER" ask sc1-ask --agent codex --scope SC1 <<<"ask 等空位" >/dev/null 2>"$T/err"; rc=$?
wait $pc1
expect '[[ $rc -eq 0 ]] && grep -q "排队等空位" "$T/err" && grep -q "排队结束" "$T/err"' "ask --scope 满额时排队，空出后发出（实际 $rc）"
expect 'grep -qxF sc1-ask "$PEER_HOME/current/SC1/.topics"' "ask --scope 把话题登记进作用域"
expect '[[ ! -e "$PEER_HOME/current/SC1/.admit" ]]' "发出后释放名额登记锁"

# 不给 --scope 的 ask 不数名额：作用域满了也直接发
FAKE_SLEEP=3 "$PEER" say qoder --scope SC1 <<<"主又忙" >/dev/null 2>&1 & pc1=$!
sleep 1
PEER_MAX_PARALLEL=1 PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" ask sc1-free --agent codex <<<"不数名额" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 0 ]] && ! grep -q "空位" "$T/err"' "ask 不给 --scope 不受上限约束（实际 $rc）"
expect '! grep -qxF sc1-free "$PEER_HOME/current/SC1/.topics"' "ask 不给 --scope 不登记进作用域"

# 话题本身在跑时先按话题忙处理：不加 --wait 立即退出 3，不去排名额
PEER_MAX_PARALLEL=1 PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" say qoder --scope SC1 <<<"撞车" >/dev/null 2>"$T/err"; rc=$?
wait $pc1
expect '[[ $rc -eq 3 ]] && grep -q "上一轮还没结束" "$T/err" && ! grep -q "空位" "$T/err"' "话题忙且满额：按话题忙退出 3（实际 $rc）"

# merge 也占名额：主话题空闲、但作用域满了时排队等空位
mc1="$(cat "$PEER_HOME/current/SC1/qoder")"
"$PEER" fork --scope SC1 --name m <<<"分支活" >/dev/null 2>&1
FAKE_SLEEP=3 "$PEER" ask sc1-ask --scope SC1 <<<"占名额" >/dev/null 2>&1 & pc1=$!
sleep 1
PEER_MAX_PARALLEL=1 PEER_WAIT_STEP=1 "$PEER" merge "$mc1.b1-m" --scope SC1 </dev/null >/dev/null 2>"$T/err"; rc=$?
wait $pc1
expect '[[ $rc -eq 0 && -f "$PEER_HOME/topics/$mc1.b1-m/merged" ]] && grep -q "排队等空位" "$T/err"' "merge 满额时排队，空出后合并（实际 $rc）"

# 同时发起：名额在作用域锁里数和占，3 个调用、上限 2，任何时刻最多 2 轮在跑，最后全部发出
for i in 1 2 3; do
  PEER_MAX_PARALLEL=2 PEER_WAIT_STEP=1 FAKE_SLEEP=3 "$PEER" ask "sc2-t$i" --agent qoder --scope SC2 <<<"并发 $i" >/dev/null 2>"$T/err$i" & eval "pc2_$i=\$!"
done
peak=0
for _ in 1 2 3 4 5 6 7 8; do
  n="$("$PEER" running --scope SC2 | grep -c '^# ')"; [[ $n -le $peak ]] || peak=$n
  sleep 0.5
done
r1=0; r2=0; r3=0; wait $pc2_1 || r1=$?; wait $pc2_2 || r2=$?; wait $pc2_3 || r3=$?
expect '[[ $peak -eq 2 ]]' "同时发起 3 轮、上限 2：峰值并发应为 2（实际 $peak）"
expect '[[ $r1 -eq 0 && $r2 -eq 0 && $r3 -eq 0 ]] && [[ $(cat "$T"/err[123] | grep -c "排队等空位") -eq 1 ]]' "三轮最终都发出，恰好一轮排过队（rc=$r1/$r2/$r3）"

# 36. opencode：首轮从 JSON 事件取会话号，续聊 -s；回答只取最后一条消息；都在 cwd 下用私有服务跑
mkdir -p "$T/oc"; : > "$OC_SESSIONS"
ans="$("$PEER" say opencode --scope S36 --cwd "$T/oc" <<<"问 opencode" 2>/dev/null)"; rc=$?
o36="$(cat "$PEER_HOME/current/S36/opencode")"
expect '[[ $rc -eq 0 && "$ans" == "opencode 回答：问 opencode" ]]' "opencode 回答只取最后一条消息（实际 rc=$rc）：$ans"
expect 'grep -q "^session=ses_fake0001$" "$PEER_HOME/topics/$o36/meta"' "opencode 会话号登记"
expect 'grep -q "^opencode run --standalone --auto --format json 问 opencode pwd=$T/oc$" "$CALLS"' "opencode 首轮参数"
"$PEER" say oc --scope S36 <<<"再问 opencode" >/dev/null 2>&1
expect 'grep -q "^opencode run --standalone --auto --format json -s ses_fake0001 再问 opencode pwd=$T/oc$" "$CALLS"' "oc 别名续聊带 -s 同一会话"
expect '[[ $(ls "$PEER_HOME/topics/$o36/raw" | grep -c "\.log$") -eq 2 ]]' "opencode 两轮落在同一话题"
FAKE_MODE=quota "$PEER" say opencode --scope S36 <<<"限流" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 4 ]] && grep -q "Rate limit exceeded" "$T/err"' "opencode 限流应退出 4（实际 $rc）"
FAKE_MODE=fail "$PEER" say opencode --scope S36 <<<"出错" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 ]]' "opencode error 事件应退出 2（实际 $rc）"
# 会话没了：-s 会静默新建同号会话，必须先拦下，不调用 run、会话号不变
: > "$OC_SESSIONS"; nc="$(grep -c "^opencode run" "$CALLS")"
"$PEER" say opencode --scope S36 <<<"会话丢了" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 2 && "$(grep -c "^opencode run" "$CALLS")" -eq $nc ]] && grep -q "找不到会话 ses_fake0001" "$T/err"' "opencode 会话丢失应退出 2 且不调用 run（实际 $rc）"
expect 'grep -q "^session=ses_fake0001$" "$PEER_HOME/topics/$o36/meta"' "opencode 会话丢失后会话号不变"
# 工具输出里的额度字样不算额度：正常退出照常成功；非 0 退出按调用失败（2），提示带退出码和已拿到的回答
: > "$OC_SESSIONS"; echo ses_fake0001 >> "$OC_SESSIONS"
ans="$(FAKE_MODE=page "$PEER" say opencode --scope S36 <<<"抓页面" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "opencode 回答：抓页面" ]]' "工具输出带额度字样不应误判（实际 rc=$rc）"
FAKE_MODE=page_rc1 "$PEER" say opencode --scope S36 <<<"抓页面后非 0" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 2 ]] && ! grep -q "额度或限流" "$T/err"' "非 0 退出且无 error 事件应退出 2、不报额度（实际 $rc）"
expect 'grep -q "opencode 退出码 1" "$T/err" && grep -q "已拿到的回答：.*\.answer" "$T/err"' "失败提示带退出码和已拿到的回答"
expect 'grep -q "已拿到的回答" "$PEER_HOME/topics/$o36/transcript.md"' "记录里留下已拿到的回答路径"
"$PEER" show opencode --scope S36 --tail 1 >/dev/null 2>&1; expect '[[ $? -eq 0 ]]' "show 认 opencode 名"
# 话题名带 opencode 的当前模型：去掉 provider/ 前缀
mkdir -p "$T/xdg/opencode"; echo '{"model":"opencode/Deep-Seek#max"}' > "$T/xdg/opencode/opencode.json"
XDG_CONFIG_HOME="$T/xdg" "$PEER" new opencode --scope S36b <<<"x" >/dev/null 2>&1
expect '[[ "$(cat "$PEER_HOME/current/S36b/opencode")" == opencode-deep-seek-max-* ]]' "opencode 话题名带模型：$(cat "$PEER_HOME/current/S36b/opencode" 2>/dev/null)"

# 37. peer 侧默认模型：$PEER_HOME/config 的 codex_model；PEER_CODEX_MODEL 覆盖；都没有时交回 codex 自己的设置
printf 'codex_model = fake-model-one   \n' > "$PEER_HOME/config"
HOME="$HM" "$PEER" say codex --scope S37 <<<"配置模型" >/dev/null 2>&1
expect 'grep -q "^codex exec -m fake-model-one --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox 配置模型$" "$CALLS"' "codex 用 peer 配置的模型"
expect '[[ "$(cat "$PEER_HOME/current/S37/codex")" =~ ^codex-fake-model-one-[0-9]{8}-[0-9]{6}(-[0-9]+)?$ ]]' "codex 新话题名带 peer 配置模型（实际 $(cat "$PEER_HOME/current/S37/codex")）"
PEER_CODEX_MODEL=fake-model-two HOME="$HM" "$PEER" new codex --scope S37b <<<"环境覆盖" >/dev/null 2>&1
expect 'grep -q "^codex exec -m fake-model-two --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox 环境覆盖$" "$CALLS"' "PEER_CODEX_MODEL 覆盖 peer 配置文件"
expect '[[ "$(cat "$PEER_HOME/current/S37b/codex")" =~ ^codex-fake-model-two-[0-9]{8}-[0-9]{6}(-[0-9]+)?$ ]]' "环境覆盖也进话题名（实际 $(cat "$PEER_HOME/current/S37b/codex")）"
rm -f "$PEER_HOME/config"
HOME="$HM" "$PEER" new codex --scope S37c <<<"无覆盖" >/dev/null 2>&1
expect 'grep -q "^codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox 无覆盖$" "$CALLS"' "无 peer 配置时不传 -m，交回 codex 自己"

# 38. peer 侧配置覆盖全部 agent；手动 --model 优先级最高
cat > "$PEER_HOME/config" <<'EOF'
codex_model=conf/codex
pi_model=conf/pi
qoder_model=conf-qoder
opencode_model=conf/opencode
EOF
"$PEER" new codex --scope S38b <<<"m codex" >/dev/null 2>&1
"$PEER" new pi --scope S38c <<<"m pi" >/dev/null 2>&1
"$PEER" new qoder --scope S38d <<<"m qoder" >/dev/null 2>&1
"$PEER" new opencode --scope S38e <<<"m opencode" >/dev/null 2>&1
expect 'grep -q "^codex exec -m conf/codex --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox m codex$" "$CALLS"' "codex 使用 peer 配置模型"
expect 'grep -q "^pi -p --mode json --model conf/pi --session-id " "$CALLS"' "pi 使用 peer 配置模型"
expect 'grep -q "^qodercli -p m qoder .* --max-output-tokens 64000 -m conf-qoder$" "$CALLS"' "qoder 使用 peer 配置模型"
expect 'grep -q "^opencode run --standalone --auto --format json --model conf/opencode " "$CALLS"' "opencode 使用 peer 配置模型"
# 手动模型：覆盖配置文件；new/say/ask/fork 都生效
"$PEER" new codex --scope S39 --model manual-codex <<<"new 手动" >/dev/null 2>&1
expect 'grep -q "^codex exec -m manual-codex --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox new 手动$" "$CALLS"' "new --model 覆盖配置"
expect '[[ "$(cat "$PEER_HOME/current/S39/codex")" == codex-manual-codex-* ]]' "手动模型进入新话题名（实际 $(cat "$PEER_HOME/current/S39/codex")）"
"$PEER" say codex --scope S39 --model manual-codex-2 <<<"say 手动" >/dev/null 2>&1
expect 'grep -q "^codex exec resume -m manual-codex-2 --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox " "$CALLS"' "say --model 覆盖配置"
"$PEER" ask t38 --agent pi --model manual-pi <<<"ask 手动" >/dev/null 2>&1
expect 'grep -q "^pi -p --mode json --model manual-pi --session-id " "$CALLS"' "ask --model 覆盖配置"
"$PEER" fork codex --scope S39 --name mm --model manual-fork <<<"fork 手动" >/dev/null 2>&1
expect 'grep -q -- "-m manual-fork" "$CALLS"' "fork --model 覆盖配置"
rm -f "$PEER_HOME/config"

# 38b. codex model#effort 与额度不足自动切兜底模型（首轮未建会话 / 执行中途已建会话 / 双模型均限流退出 4）
cat > "$PEER_HOME/config" <<'EOF'
codex_model=codex/gpt-6.2-sol#high
codex_fallback_model=group/deepseek-flash-max-1m#max
EOF
ans="$("$PEER" new codex --scope S38f <<<"带强度" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：带强度" ]]' "codex model#effort 正常执行（实际 rc=$rc）"
expect 'grep -q "^codex exec -m codex/gpt-6.2-sol -c model_reasoning_effort=\"high\" --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox 带强度$" "$CALLS"' "codex model#effort 展开为 -m 与 -c model_reasoning_effort"
# 场景 1：首轮主模型直接额度不够（无会话号）→ 自动用兜底模型重发原任务
ans="$(FAKE_MODE=quota_sol "$PEER" new codex --scope S38g <<<"直接限流任务" 2>"$T/err")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：直接限流任务" ]] && grep -q "自动切换兜底模型 group/deepseek-flash-max-1m#max 重新执行" "$T/err"' "codex 首轮直接额度不足自动切兜底重发（实际 rc=$rc）"
expect 'grep -q "^codex exec -m group/deepseek-flash-max-1m -c model_reasoning_effort=\"max\" --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox 直接限流任务$" "$CALLS"' "兜底模型带 -c model_reasoning_effort=max"
# 场景 2：任务执行一半主模型额度不够（已建会话 thread_id）→ 自动用兜底模型 resume 同一会话接续
ans="$(FAKE_MODE=quota_mid_sol "$PEER" new codex --scope S38h <<<"中途限流任务" 2>"$T/err")"; rc=$?
c38h="$(cat "$PEER_HOME/current/S38h/codex")"
expect '[[ $rc -eq 0 ]] && grep -q "自动切换兜底模型 group/deepseek-flash-max-1m#max 接续会话 01a2120a-1111-2222-3333-444455556666" "$T/err"' "codex 中途额度不足自动切兜底 resume 原会话（实际 rc=$rc）"
expect 'grep -q "^codex exec resume -m group/deepseek-flash-max-1m -c model_reasoning_effort=\"max\" --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox 01a2120a-1111-2222-3333-444455556666 " "$CALLS"' "中途切兜底走 exec resume 并携带原 thread_id"
expect '[[ "$(sed -n "s/^session=//p" "$PEER_HOME/topics/$c38h/meta")" == "01a2120a-1111-2222-3333-444455556666" && -f "$PEER_HOME/topics/$c38h/raw/001-codex.log.quota" ]]' "中途切兜底保留原会话号并归档 .quota 原始日志"
# 场景 3：主模型和兜底模型均限流 → 退出 4，不死循环
FAKE_MODE=quota "$PEER" new codex --scope S38i <<<"全限流" >/dev/null 2>"$T/err"; rc=$?
expect '[[ $rc -eq 4 ]]' "主模型和兜底模型均限流应退出 4（实际 $rc）"
# 场景 4：已有会话第 2 轮续聊时主模型限流 → resume 同一会话切兜底；第 3 轮恢复后重新优先尝试主模型
"$PEER" new codex --scope S38j <<<"第一轮正常" >/dev/null 2>&1
c38j="$(cat "$PEER_HOME/current/S38j/codex")"
s38j="$(sed -n "s/^session=//p" "$PEER_HOME/topics/$c38j/meta")"
ans="$(FAKE_MODE=quota_mid_sol "$PEER" say codex --scope S38j <<<"第二轮限流" 2>"$T/err")"; rc=$?
expect '[[ $rc -eq 0 && "$(sed -n "s/^session=//p" "$PEER_HOME/topics/$c38j/meta")" == "$s38j" ]] && grep -q "接续会话 $s38j" "$T/err"' "第 2 轮续聊限流自动切兜底且保持原会话号（实际 rc=$rc）"
"$PEER" say codex --scope S38j <<<"第三轮恢复" >/dev/null 2>&1
expect 'grep -q "^codex exec resume -m codex/gpt-6.2-sol -c model_reasoning_effort=\"high\" .* $s38j 第三轮恢复$" "$CALLS"' "第 3 轮额度恢复后重新优先使用主模型"
# 场景 5：PEER_CODEX_FALLBACK_MODEL 环境变量优先覆盖 config；limit reached 错误文案同样触发兜底
ans="$(FAKE_MODE=limit_reached_sol PEER_CODEX_FALLBACK_MODEL="env/fallback-model#xhigh" "$PEER" new codex --scope S38k <<<"环境兜底" 2>"$T/err")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：环境兜底" ]]' "limit reached 触发且 PEER_CODEX_FALLBACK_MODEL 生效（实际 rc=$rc）"
expect 'grep -q "^codex exec -m env/fallback-model -c model_reasoning_effort=\"xhigh\" .* 环境兜底$" "$CALLS"' "环境变量兜底模型与强度生效"
# 场景 6：非额度普通失败绝不触发兜底（只调 1 次 codex，退出 2）
nc="$(grep -c "^codex " "$CALLS")"
FAKE_MODE=fail "$PEER" new codex --scope S38l <<<"普通失败不兜底" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 2 && "$(grep -c "^codex " "$CALLS")" -eq $((nc + 1)) ]]' "普通失败不触发兜底模型（实际 rc=$rc）"
# 场景 7：手动 --model 已等于兜底模型时遇限流不重复调用（只调 1 次，退出 4）
nc="$(grep -c "^codex " "$CALLS")"
FAKE_MODE=quota "$PEER" new codex --scope S38m --model "group/deepseek-flash-max-1m#max" <<<"同模型不重试" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 4 && "$(grep -c "^codex " "$CALLS")" -eq $((nc + 1)) ]]' "当前模型等于兜底模型时不重复重试（实际 rc=$rc）"
# 场景 8：codex 收到 429 后卡在 Reconnecting 1/5 不退出 → 按 PEER_FALLBACK_ABORT_SEC 快速熔断并 resume 切兜底（不等 30s 超时）
t0="$(date +%s)"
ans="$(FAKE_MODE=quota_hang_sol PEER_FALLBACK_ABORT_SEC=1 "$PEER" new codex --scope S38n <<<"卡死限流任务" 2>"$T/err")"; rc=$?
dt=$(( $(date +%s) - t0 ))
c38n="$(cat "$PEER_HOME/current/S38n/codex")"
expect '[[ $rc -eq 0 && $dt -lt 10 ]] && grep -q "自动切换兜底模型 group/deepseek-flash-max-1m#max 接续会话 01a2120a-2222-3333-4444-555566667777" "$T/err"' "429 卡死重连应秒级熔断切兜底并 resume 原会话（rc=$rc, 耗时=${dt}s）"
expect 'grep -q "^codex exec resume -m group/deepseek-flash-max-1m -c model_reasoning_effort=\"max\" .* 01a2120a-2222-3333-4444-555566667777 " "$CALLS"' "卡死熔断后走 exec resume 保留 thread_id"
expect '[[ -f "$PEER_HOME/topics/$c38n/raw/001-codex.log.quota" ]]' "卡死熔断归档 .quota 日志"
# 场景 9：瞬时 429 后很快重连恢复并 turn.completed → 不误判失败、不触发兜底
nc="$(grep -c "^codex " "$CALLS")"
ans="$(FAKE_MODE=transient_429_ok PEER_FALLBACK_ABORT_SEC=3 "$PEER" new codex --scope S38o <<<"瞬时恢复任务" 2>"$T/err")"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：瞬时恢复任务" && "$(grep -c "^codex " "$CALLS")" -eq $((nc + 1)) ]]' "瞬时 429 恢复并 turn.completed 不误切兜底（rc=$rc）"
# 场景 10：逗号分隔多级兜底链 + 下划线 usage_limit_exceeded → 依次顺延直到成功
ans="$(FAKE_MODE=quota_chain PEER_CODEX_FALLBACK_MODEL="alt/backup-1#medium, group/deepseek-flash-max-1m#max" "$PEER" new codex --scope S38p <<<"多级兜底任务" 2>"$T/err")"; rc=$?
c38p="$(cat "$PEER_HOME/current/S38p/codex")"
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：多级兜底任务" ]]' "多级兜底链依次顺延成功（rc=$rc）"
expect 'grep -q "自动切换兜底模型 alt/backup-1#medium 重新执行" "$T/err" && grep -q "自动切换兜底模型 group/deepseek-flash-max-1m#max 重新执行" "$T/err"' "多级兜底日志依次记录两次切换"
expect '[[ -f "$PEER_HOME/topics/$c38p/raw/001-codex.log.quota" && -f "$PEER_HOME/topics/$c38p/raw/001-codex.log.quota.2" ]]' "多级兜底归档各次 .quota 原始日志"
rm -f "$PEER_HOME/config"

# 37. gc：默认只列出；--yes 只删能证明是残留的，有会话的话题、未合并分支、活锁、新空壳不动
G="$T/gchome"; old() { python3 -I -c 'import os,sys,time; t=time.time()-3*86400
for r in sys.argv[1:]:
  for p in ([r] if not os.path.isdir(r) else [r]+[os.path.join(d,n) for d,ds,fs in os.walk(r) for n in ds+fs]): os.utime(p,(t,t))' "$@"; }
mkdir -p "$G/topics/real/raw" "$G/topics/real.b1" "$G/topics/shell/raw" "$G/topics/young/raw" "$G/topics/dead/lock" "$G/topics/busy/lock" "$G/res/phone" "$G/current/S/" "$G/current/E"
printf 'agent=qoder\nsession=s1\n' > "$G/topics/real/meta"; echo real.b1 > "$G/topics/real/branches"; echo shell.gone >> "$G/topics/real/branches"
printf 'agent=qoder\nsession=s2\n' > "$G/topics/real.b1/meta"; echo real > "$G/topics/real.b1/parent"
printf 'agent=qoder\nsession=s3\n' > "$G/topics/dead/meta"; echo 999999 > "$G/topics/dead/lock/pid"
printf 'agent=qoder\nsession=s4\n' > "$G/topics/busy/meta"; sleep 30 & gcp=$!; echo $gcp > "$G/topics/busy/lock/pid"
echo 999998 > "$G/res/phone/pid"; echo x > "$G/topics/shell/transcript.md"; echo y > "$G/topics/young/transcript.md"
echo real > "$G/current/S/qoder"; echo shell > "$G/current/S/codex"; echo legacyt > "$G/current/S/legacyagent"; echo qoder > "$G/current/S/.last"
printf 'real\nshell\nnope\nreal.b1\n' > "$G/current/S/.topics"; echo nope > "$G/current/E/pi"; echo legacyagent > "$G/current/E/.last"
old "$G/topics/shell" "$G/current" "$G/topics/dead/lock" "$G/res/phone"
PEER_HOME="$G" "$PEER" gc > "$T/gc1"; rc=$?
expect '[[ $rc -eq 0 ]] && grep -q "汇总：死锁 2、空壳话题 1、悬空指针 4、作用域登记 2 条（可删）" "$T/gc1"' "gc 默认列出各类残留（$(grep 汇总 "$T/gc1")）"
expect '[[ -d "$G/topics/shell" && -d "$G/topics/dead/lock" && -f "$G/current/S/legacyagent" ]] && grep -q "加 --yes" "$T/gc1"' "gc 不带 --yes 什么都不删"
expect 'grep -q "未合并的分支共 1 个" "$T/gc1" && ! grep -q "有未提交改动" "$T/gc1"' "gc 报告未合并分支个数，目录不是 worktree 时不点名"
git init -q "$T/gcrepo" && git -C "$T/gcrepo" commit -q --allow-empty -m init && git -C "$T/gcrepo" worktree add -q "$T/gcwt" 2>/dev/null
echo dirty > "$T/gcwt/f"; printf 'agent=qoder\nsession=s2\ncwd=%s\n' "$T/gcwt" > "$G/topics/real.b1/meta"
expect 'PEER_HOME="$G" "$PEER" gc | grep -q "未合并分支的 worktree 有未提交改动：real.b1 → $T/gcwt（1 个文件"' "未合并分支的 worktree 有未提交改动时点名"
PEER_HOME="$G" "$PEER" gc --yes > "$T/gc2"; rc=$?
expect '[[ $rc -eq 0 && ! -e "$G/topics/shell" && ! -e "$G/topics/dead/lock" && ! -e "$G/res/phone" ]]' "gc --yes 删掉死锁和空壳话题（实际 $rc）"
expect '[[ -d "$G/topics/young" && -f "$G/topics/dead/meta" && -d "$G/topics/busy/lock" && -f "$G/topics/real.b1/meta" ]]' "新空壳、有会话的话题、活锁、未合并分支保留"
expect '[[ ! -e "$G/current/S/codex" && ! -e "$G/current/S/legacyagent" && -f "$G/current/S/qoder" && -f "$G/current/S/.last" ]]' "删悬空和已移除 agent 的指针，留有效指针"
expect '[[ "$(cat "$G/current/S/.topics")" == $'"'"'real\nreal.b1'"'"' && ! -e "$G/current/E" ]]' "作用域登记去掉悬空条目，清空的作用域目录删除"
expect '[[ "$(cat "$G/topics/real/branches")" == real.b1 ]]' "分支清单去掉不存在的条目"
PEER_HOME="$G" "$PEER" gc > "$T/gc3"
expect 'grep -q "汇总：死锁 0、空壳话题 0、悬空指针 0、作用域登记 0 条" "$T/gc3" && ! grep -q "加 --yes" "$T/gc3"' "回收后再跑 gc 没有可删项"
kill $gcp 2>/dev/null
"$PEER" gc --bogus >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "gc 未知参数退出 1"

# 38. 调度者是谁都行：不给 --scope 时按进程链取最近的宿主，用它的会话号当作用域、用它的名字记发起方
HB="$T/hosts"; mkdir -p "$HB"
for h in claude codex opencode pi agy qodercli; do printf '#!/usr/bin/env bash\n"$@"\n' > "$HB/$h"; chmod +x "$HB/$h"; done
hrun() { env -u PEER_SCOPE -u PEER_FROM CLAUDE_CODE_SESSION_ID=outer-claude "$@"; }
hscope() { hrun "$@" "$PEER" current 2>&1 | sed -n 's/^（作用域 \(.*\) 没有当前话题）$/\1/p'; }
expect '[[ "$(hscope "$HB/claude")" == outer-claude ]]' "Claude 宿主沿用裸会话号（实际 $(hscope "$HB/claude")）"
expect '[[ "$(hscope env CODEX_THREAD_ID=th-1 "$HB/codex")" == codex-th-1 ]]' "codex 宿主取 CODEX_THREAD_ID，继承来的 Claude 变量不算"
expect '[[ "$(hscope env OPENCODE_SESSION_ID=ses_x "$HB/opencode")" == opencode-ses_x ]]' "opencode 宿主取 OPENCODE_SESSION_ID"
expect '[[ "$(hscope env PI_SESSION_ID=p1 "$HB/pi")" == pi-p1 ]]' "pi 宿主取 PI_SESSION_ID"
expect '[[ "$(hscope env ANTIGRAVITY_CONVERSATION_ID=c1 "$HB/agy")" == agy-c1 ]]' "agy 宿主取 ANTIGRAVITY_CONVERSATION_ID"
expect '[[ "$(hscope "$HB/qodercli")" =~ ^qoder-pid[0-9]+$ ]]' "qoder 宿主用 qodercli 进程号（实际 $(hscope "$HB/qodercli")）"
expect '[[ "$(hscope env CODEX_THREAD_ID=th-2 "$HB/claude" "$HB/codex")" == codex-th-2 ]]' "嵌套时取最近的宿主"
expect '[[ "$(hscope env -u CODEX_THREAD_ID -u CODEX_SESSION_ID "$HB/claude" "$HB/codex")" == outer-claude ]]' "最近的宿主没给会话号时往外找"
expect '[[ "$(hrun env PEER_SCOPE=pinned "$HB/codex" "$PEER" current 2>&1)" == *"作用域 pinned"* ]]' "PEER_SCOPE 优先于识别"
hrun env ANTIGRAVITY_CONVERSATION_ID=c2 "$HB/agy" "$PEER" say qoder <<<"agy 来调度" >/dev/null 2>&1; rc=$?
t38="$(cat "$PEER_HOME/current/agy-c2/qoder" 2>/dev/null)"
expect '[[ $rc -eq 0 && -n "$t38" ]] && grep -q "^## .*agy → qoder" "$PEER_HOME/topics/$t38/transcript.md"' "agy 调度：落在 agy 作用域，记录发起方是 agy（实际 $rc）"
expect 'hrun env ANTIGRAVITY_CONVERSATION_ID=c2 "$HB/agy" "$PEER" status | grep -q "^# $t38"' "同一宿主会话里 status 不给 --scope 也找得到"
expect '! hrun env ANTIGRAVITY_CONVERSATION_ID=c3 "$HB/agy" "$PEER" status | grep -q "^# $t38"' "另一个宿主会话看不到"
FAKE_SLEEP=3 hrun env ANTIGRAVITY_CONVERSATION_ID=c2 "$HB/agy" "$PEER" say qoder <<<"慢" >/dev/null 2>&1 & p38=$!
sleep 1
expect 'hrun env ANTIGRAVITY_CONVERSATION_ID=c2 "$HB/agy" "$PEER" running | grep -q "^# $t38" && ! hrun env ANTIGRAVITY_CONVERSATION_ID=c3 "$HB/agy" "$PEER" running | grep -q "^# $t38"' "running 不给参数只看本宿主会话"
expect 'hrun env ANTIGRAVITY_CONVERSATION_ID=c3 "$HB/agy" "$PEER" running --all | grep -q "^# $t38"' "running --all 看全部"
wait $p38

# 39. codex 工具输出含 429/rate limit 后超时：按超时退出 5，不误判为额度退出 4
FAKE_MODE=timeout_tool_429 PEER_TIMEOUT=2 "$PEER" new codex <<<"测工具输出429超时" >"$T/t39.out" 2>"$T/t39.err"; rc=$?
expect '[[ $rc -eq 5 ]]' "codex 工具输出含 429 后超时应退出 5 而非 4（实际 $rc）"
expect 'grep -q "超过 2 秒被中断" "$T/t39.err" && ! grep -q "额度或限流" "$T/t39.err"' "stderr 报超时中断而非额度限流"

# 40. --uses 多资源按字典序去重加锁：反序并发不死锁、重复资源名不卡住
"$PEER" say qoder --scope S40a <<<"a" >/dev/null 2>&1
"$PEER" say qoder --scope S40b <<<"b" >/dev/null 2>&1
FAKE_SLEEP=1 PEER_WAIT=10 PEER_WAIT_STEP=1 "$PEER" say qoder --scope S40a --uses zeta,alpha,alpha <<<"多资源A" >/dev/null 2>"$T/e40a" & p40a=$!
FAKE_SLEEP=1 PEER_WAIT=10 PEER_WAIT_STEP=1 "$PEER" say qoder --scope S40b --uses alpha,zeta <<<"多资源B" >/dev/null 2>"$T/e40b" & p40b=$!
r40a=0; r40b=0; wait $p40a || r40a=$?; wait $p40b || r40b=$?
expect '[[ $r40a -eq 0 && $r40b -eq 0 ]]' "反序多资源 --uses 并发不应死锁（rc=$r40a/$r40b）"
expect '[[ ! -e "$PEER_HOME/res/alpha" && ! -e "$PEER_HOME/res/zeta" ]]' "多资源 --uses 结束后锁全部释放"

# 41. 以 - 开头的消息：codex（首轮与续聊）和 pi 自动加 -- 防止被下游当成 flag
ans="$("$PEER" new codex --scope S41 <<<"---" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：---" ]]' "codex 首轮 - 开头消息正常返回（实际 rc=$rc）"
expect 'grep -q -- "^codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -- ---$" "$CALLS"' "codex 首轮 - 开头消息自动插入 --"
s41="$(sed -n "s/^session=//p" "$PEER_HOME/topics/$(cat "$PEER_HOME/current/S41/codex")/meta")"
ans="$("$PEER" say codex --scope S41 <<<"--unknown-flag" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "codex 回答：--unknown-flag" ]]' "codex 续聊 - 开头消息正常返回（实际 rc=$rc）"
expect 'grep -q -- "^codex exec resume --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -- $s41 --unknown-flag$" "$CALLS"' "codex 续聊 - 开头消息自动插入 --"
ans="$("$PEER" ask t41pi --agent pi <<<"--not-a-flag" 2>/dev/null)"; rc=$?
expect '[[ $rc -eq 0 && "$ans" == "pi 回答：--not-a-flag" ]]' "pi - 开头消息正常返回（实际 rc=$rc）"
expect 'grep -q -- "^pi -p --mode json --session-id .* -- --not-a-flag$" "$CALLS"' "pi - 开头消息自动插入 --"

# 42. say / new 遇到并发满额排队超时（退出 3）时不污染已有 current 指针、.last 与 .topics
"$PEER" say qoder --scope S42 <<<"q1" >/dev/null 2>&1
"$PEER" say codex --scope S42 <<<"c1" >/dev/null 2>&1
c42="$(cat "$PEER_HOME/current/S42/codex")"
nt42="$(wc -l < "$PEER_HOME/current/S42/.topics" | tr -d ' ')"
FAKE_SLEEP=4 "$PEER" say qoder --scope S42 <<<"占槽" >/dev/null 2>&1 & p42=$!
sleep 1
PEER_MAX_PARALLEL=1 PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" new codex --scope S42 <<<"满额new" >/dev/null 2>"$T/e42"; rc=$?
expect '[[ $rc -eq 3 && "$(cat "$PEER_HOME/current/S42/codex")" == "$c42" ]]' "new 排队超时退出 3 且保留原有 current 指针（实际 rc=$rc）"
expect '[[ "$(wc -l < "$PEER_HOME/current/S42/.topics" | tr -d " ")" -eq $nt42 ]]' "new 排队超时不向 .topics 写入空壳登记"
PEER_MAX_PARALLEL=1 PEER_WAIT=1 PEER_WAIT_STEP=1 "$PEER" say pi --scope S42 <<<"满额pi" >/dev/null 2>&1; rc=$?
wait $p42
expect '[[ $rc -eq 3 && ! -e "$PEER_HOME/current/S42/pi" && "$(cat "$PEER_HOME/current/S42/.last")" == qoder ]]' "新 agent 排队超时不建指针且不覆盖 .last（实际 rc=$rc）"

# 43. 并行 fork 同名分支自动顺延 .b1 / .b2，不撞锁失败也不误复用已完成的 .b1
"$PEER" say qoder --scope S43 <<<"主43" >/dev/null 2>&1
m43="$(cat "$PEER_HOME/current/S43/qoder")"
FAKE_SLEEP=2 "$PEER" fork --scope S43 --name dup <<<"并行A" >/dev/null 2>"$T/e43a" & p43a=$!
FAKE_SLEEP=2 "$PEER" fork --scope S43 --name dup <<<"并行B" >/dev/null 2>"$T/e43b" & p43b=$!
r43a=0; r43b=0; wait $p43a || r43a=$?; wait $p43b || r43b=$?
expect '[[ $r43a -eq 0 && $r43b -eq 0 ]]' "并发同名 fork 都应成功顺延编号（rc=$r43a/$r43b）"
expect '[[ -f "$PEER_HOME/topics/$m43.b1-dup/meta" && -f "$PEER_HOME/topics/$m43.b2-dup/meta" ]]' "并发同名 fork 分别落成 .b1-dup 和 .b2-dup"
expect '[[ $(ls "$PEER_HOME/topics/$m43.b1-dup/raw" | grep -c "\.log$") -eq 1 && $(ls "$PEER_HOME/topics/$m43.b2-dup/raw" | grep -c "\.log$") -eq 1 ]]' "并发同名 fork 各占独立 1 轮，互不串话"

# 44. current / status / running 严格参数校验，且 running 更新时间不会出现负数
for cmd in current status running; do
  watchdog "$PEER" "$cmd" --scope >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "$cmd --scope 缺值应退出 1"
  "$PEER" "$cmd" --bogus >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "$cmd 未知参数应退出 1"
done
FAKE_SLEEP=4 "$PEER" say qoder --scope S44 <<<"测未来mtime" >/dev/null 2>&1 & p44=$!
for _ in $(seq 50); do c44="$(cat "$PEER_HOME/current/S44/qoder" 2>/dev/null)"; [[ -n "$c44" && -f "$PEER_HOME/topics/$c44/raw/001-qoder.log" ]] && break; sleep 0.1; done
perl -e '$t = time + 120; utime $t, $t, shift' "$PEER_HOME/topics/$c44/raw/001-qoder.log"
r44="$("$PEER" running --scope S44)"
wait $p44
expect 'grep -q "0 分 00 秒 前更新" <<<"$r44" && ! grep -q "分 -" <<<"$r44"' "running 日志更新时间为未来时钳位为 0 分 00 秒，不出现负数"

# 45. gc 清理 rounds/ 孤立标记文件，且不误伤新标记或锁引用中的标记
G45="$T/gc45"; mkdir -p "$G45/rounds" "$G45/topics/live45/lock"
sleep 30 & p45=$!; echo "$p45" > "$G45/topics/live45/lock/pid"
printf 'sid=%s\ntoken=live-tok\n' "$p45" > "$G45/topics/live45/lock/round"
: > "$G45/rounds/live-tok"; : > "$G45/rounds/orphan-tok"; : > "$G45/rounds/young-tok"
old "$G45/rounds/live-tok" "$G45/rounds/orphan-tok"
PEER_HOME="$G45" "$PEER" gc > "$T/gc45.1"; rc=$?
expect '[[ $rc -eq 0 ]] && grep -q "孤立标记（可删）：.*/rounds/orphan-tok" "$T/gc45.1" && grep -q "孤立标记 1（可删）" "$T/gc45.1" && grep -q "加 --yes" "$T/gc45.1"' "gc dry-run 报告孤立标记且提示 --yes（实际 rc=$rc）"
expect '! grep -q "live-tok\|young-tok" "$T/gc45.1"' "gc 不误报活锁引用或新建的标记文件"
PEER_HOME="$G45" "$PEER" gc --yes > "$T/gc45.2"; rc=$?
expect '[[ $rc -eq 0 && ! -e "$G45/rounds/orphan-tok" && -f "$G45/rounds/live-tok" && -f "$G45/rounds/young-tok" ]]' "gc --yes 只删孤立标记，保留活锁与新标记（实际 rc=$rc）"
PEER_HOME="$G45" "$PEER" gc > "$T/gc45.3"
expect 'grep -q "汇总：死锁 0、空壳话题 0、悬空指针 0、作用域登记 0 条（可删）" "$T/gc45.3" && ! grep -q "孤立标记" "$T/gc45.3"' "清完孤立标记后汇总回到标准格式"
kill $p45 2>/dev/null

# 46. spawn 广度探路（默认 claude:15 + deepseek1214 + 只读隔离；兼容显式 --mix 多 CLI）与 merge --unmerged --digest 归档
# 46a. 参数防呆校验
"$PEER" spawn --scope S46bad <<<"没有标签的纯文本" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "spawn 无 @标签 分块应退出 1"
"$PEER" spawn dst --mix dst:2,codex:2 --scope S46bad <<'EOF' >/dev/null 2>&1
@a1
任务1
EOF
expect '[[ $? -eq 1 ]]' "spawn 同时传 agent 与 --mix 应退出 1"
"$PEER" spawn -n 3 --scope S46bad <<'EOF' >/dev/null 2>&1
@a1
任务1
@a2
任务2
EOF
expect '[[ $? -eq 1 ]]' "spawn -n 与实际子任务块数不符应退出 1"

# 46b. 无前置主话题直接默认 15 路（全部走 claude×15 + deepseek1214）与 0 轮锚点归档
: > "$CALLS"
{
  echo "@preamble"
  echo "只读排查，附文件路径与行号"
  for idx in $(seq -w 1 15); do
    echo "@angle-$idx"
    echo "排查方向 $idx"
  done
} | PEER_SPAWN_STAGGER=0 "$PEER" spawn --scope S46a > "$T/sp46a.out" 2> "$T/sp46a.err"; rc=$?
expect '[[ $rc -eq 0 ]] && grep -q "成功=15/15" "$T/sp46a.out"' "默认 15 路 spawn 全部成功（实际 rc=$rc）"
expect 'grep -q "claude×15" "$T/sp46a.out" && ! grep -q "codex×\|dst×" "$T/sp46a.out"' "默认 15 路全部走 claude"
sp_anchor="$(sed -n 's/^# Spawn 汇总：主话题=\([^ ]*\).*/\1/p' "$T/sp46a.out" | head -1)"
expect '[[ "$sp_anchor" == spawn-* && "$(sed -n "s/^session=//p" "$PEER_HOME/topics/$sp_anchor/meta")" == "anchor" ]]' "无主话题时自动建立 spawn 聚合锚点（$sp_anchor）"
expect '[[ ! -e "$PEER_HOME/current/S46a/claude" && ! -e "$PEER_HOME/current/S46a/.last" ]]' "spawn 锚点不污染单 agent 当前续聊指针"
expect '[[ $(wc -l < "$PEER_HOME/topics/$sp_anchor/branches" | tr -d " ") -eq 15 ]]' "锚点下登记 15 个分支"
# 验证 15 路 claude 均启用只读禁写工具与 deepseek1214[1m]#max 映射
expect '[[ $(grep -c "^claude -p --output-format stream-json --verbose --dangerously-skip-permissions --disallowedTools Write,Edit,NotebookEdit --model group/deepseek1214\[1m\] --effort max -- " "$CALLS") -eq 15 ]]' "15 路 claude 均启用禁写工具与 group/deepseek1214[1m]#max"
# 显式 --mix dst:1,claude:1,codex:1 仍完整支持三 CLI 交错只读与 deepseek1214 适配
: > "$CALLS"
PEER_SPAWN_STAGGER=0 "$PEER" spawn --mix dst:1,claude:1,codex:1 --scope S46mix <<'EOF' > "$T/sp46mix.out" 2>/dev/null
@m1
方向1
@m2
方向2
@m3
方向3
EOF
expect '[[ $? -eq 0 ]] && grep -q "claude×1" "$T/sp46mix.out" && grep -q "codex×1" "$T/sp46mix.out" && grep -q "dst×1" "$T/sp46mix.out"' "显式 --mix 三 CLI 交错配比正常"
expect '[[ $(grep -c "^dsh .* --permission-mode read-only .* -- " "$CALLS") -eq 1 ]] && [[ $(grep -c "^dsh-patch .*\"provider\": \"magpie\".*\"model\": \"group/deepseek1214\".*\"reasoningEffort\": \"max\"" "$CALLS") -eq 1 ]] && [[ $(grep -c "^codex exec -m group/deepseek1214 -c model_reasoning_effort=\"max\" --json --skip-git-repo-check -s read-only " "$CALLS") -eq 1 ]]' "显式 --mix 下 dst/codex 均启用只读与 deepseek1214 映射"
calls_before_merge="$(wc -l < "$CALLS" | tr -d ' ')"
"$PEER" merge --unmerged --digest --scope S46a <<<"15 路浓缩结论：采用方案 B" > "$T/mg46a.out" 2> "$T/mg46a.err"; rc=$?
calls_after_merge="$(wc -l < "$CALLS" | tr -d ' ')"
expect '[[ $rc -eq 0 && "$calls_before_merge" -eq "$calls_after_merge" ]]' "锚点主话题 merge --unmerged --digest 零额外 LLM 调用（rc=$rc）"
expect 'grep -q "15 路浓缩结论：采用方案 B" "$PEER_HOME/topics/$sp_anchor/transcript.md"' "浓缩结论写入锚点 transcript.md"
expect '[[ $(ls "$PEER_HOME/topics/$sp_anchor".b*/merged 2>/dev/null | wc -l | tr -d " ") -eq 15 ]]' "15 个分支全部标记 merged"
"$PEER" ask "$sp_anchor" <<<"直接问锚点" >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "不能直接对 anchor 锚点发 ask"
"$PEER" attach "$sp_anchor" --scope S46a >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "不能把 anchor 锚点 attach 为续聊话题"

# 46c. 已有活跃主话题中途 spawn + 单轮 merge --unmerged --digest 回灌主会话（含部分分支失败容错）
"$PEER" say claude --scope S46b <<<"主线起盘" >/dev/null 2>&1
m46b="$(cat "$PEER_HOME/current/S46b/claude")"
: > "$CALLS"
# 让 pi 模拟失败、dst 与 codex 成功，验证部分成功仍返回 0 且 --digest 可一并归档
PI_SESSION_DIR="$T/missing_pi_dir" PEER_SPAWN_STAGGER=0 "$PEER" spawn --scope S46b --mix dst:1,codex:1,pi:1 <<'EOF' > "$T/sp46b.out" 2> "$T/sp46b.err"
@s1
查模块1
@s2
查模块2
@s3
查模块3
EOF
rc=$?
expect '[[ $rc -eq 0 ]] && grep -q "主话题=$m46b 成功=2/3" "$T/sp46b.out" && grep -q "失败 rc=2" "$T/sp46b.out"' "部分成功时 spawn 仍退出 0 并标出失败分支（实际 rc=$rc）"
expect '[[ "$(cat "$PEER_HOME/current/S46b/claude")" == "$m46b" ]]' "中途 spawn 不改活跃主话题指针"
: > "$CALLS"
"$PEER" merge --unmerged --digest --scope S46b <<<"中途探路浓缩结论：定位到死锁点" > "$T/mg46b.out" 2> "$T/mg46b.err"; rc=$?
expect '[[ $rc -eq 0 && $(grep -c "^claude " "$CALLS") -eq 1 ]]' "活跃主话题 merge --unmerged --digest 仅触发 1 轮主会话续聊（rc=$rc）"
expect 'grep -q "中途探路浓缩结论：定位到死锁点" "$PEER_HOME/topics/$m46b/transcript.md"' "浓缩结论已并入活跃主话题记录"
expect '[[ $(ls "$PEER_HOME/topics/$m46b".b*/merged 2>/dev/null | wc -l | tr -d " ") -eq 3 ]]' "全部 3 个分支（含失败分支）均归档为 merged"

# 46d. 参数缺值看门狗与错误输入护栏
for opt in --mix -n --count --parallel --timeout --scope --from --cwd --model; do
  watchdog "$PEER" spawn "$opt" </dev/null >/dev/null 2>&1
  expect '[[ $? -eq 1 ]]' "spawn $opt 缺值应退出 1"
done
for opt in --from --scope --model; do
  watchdog "$PEER" merge "$opt" </dev/null >/dev/null 2>&1
  expect '[[ $? -eq 1 ]]' "merge $opt 缺值应退出 1"
done
"$PEER" spawn --bogus </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "spawn 未知参数应退出 1"
"$PEER" spawn --scope S46bad <<'EOF' >/dev/null 2>&1
@preamble [claude]
非法头
@a1
内容
EOF
expect '[[ $? -eq 1 ]]' "@preamble 指定 agent 应退出 1"
"$PEER" spawn --scope S46bad <<'EOF' >/dev/null 2>&1
@empty_task

EOF
expect '[[ $? -eq 1 ]]' "空子任务块应退出 1"
"$PEER" merge --unmerged "$sp_anchor.b1-angle-01" --scope S46a </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "merge 同时传 --unmerged 与分支名应退出 1"
"$PEER" merge --unmerged --digest --scope S46a </dev/null >/dev/null 2>&1; expect '[[ $? -eq 1 ]]' "merge --digest 空摘要应退出 1"

# 46e. ~/.peer/config 的 spawn_* 配置优先级、单块 [agent] 钉死、单 agent 参数与代码 @Override 防误切
printf 'spawn_mix = codex:2,dst:1\nspawn_model = conf/global#low\nspawn_dst_model = magpie:conf/dst-only#high\n' > "$PEER_HOME/config"
: > "$CALLS"
PEER_SPAWN_STAGGER=0 "$PEER" spawn --scope S46cfg <<'EOF' > "$T/sp46cfg.out" 2> "$T/sp46cfg.err"
@@Preamble
公共说明
@k1
含装饰器的代码片段：
@Override
public void run() {}
@deepseek-ai/dsh-tool-web
@k2
第二块走 dst 槽位
@@PinnedBlock [claude-code]
钉死走 claude 的块
EOF
rc=$?
rm -f "$PEER_HOME/config"
expect '[[ $rc -eq 0 ]] && grep -q "成功=3/3" "$T/sp46cfg.out"' "spawn 配置优先级与 @@标签 混合解析成功（rc=$rc）"
sp_cfg_anchor="$(sed -n 's/^# Spawn 汇总：主话题=\([^ ]*\).*/\1/p' "$T/sp46cfg.out" | head -1)"
expect 'grep -q "@Override" "$PEER_HOME/topics/$sp_cfg_anchor.b1-k1/task" && grep -q "@deepseek-ai/dsh-tool-web" "$PEER_HOME/topics/$sp_cfg_anchor.b1-k1/task"' "正文内 @Override 与 @scope/pkg 不被误切为新任务块"
expect '[[ "$(sed -n "s/^agent=//p" "$PEER_HOME/topics/$sp_cfg_anchor.b3-PinnedBlock/meta")" == "claude" ]]' "@@标签 [claude-code] 归一化钉死为 claude"
expect 'grep -q "^codex exec -m conf/global -c model_reasoning_effort=\"low\" " "$CALLS"' "spawn_model 配置对 codex 生效"
expect 'grep -q "^dsh-patch .*\"provider\": \"magpie\".*\"model\": \"conf/dst-only\".*\"reasoningEffort\": \"high\"" "$CALLS"' "spawn_dst_model 优先于全局 spawn_model"
: > "$CALLS"
PEER_SPAWN_STAGGER=0 "$PEER" spawn claude-code -n 2 --model cli/override#medium --scope S46single <<'EOF' > "$T/sp46s.out" 2>/dev/null
@c1
单agent块1
@c2
单agent块2
EOF
expect '[[ $? -eq 0 && $(grep -c "^claude .* --model cli/override --effort medium -- " "$CALLS") -eq 2 ]]' "spawn 指定单 agent 别名与 --model 命令行最高优先级生效"

# 46f. --parallel 限流排队（小于默认 10 时严格按 --parallel 限流）与全失败退出码透传（5 超时 / 4 限流 / 2 失败）
FAKE_SLEEP=2 PEER_WAIT_STEP=1 PEER_SPAWN_STAGGER=0 "$PEER" spawn --scope S46par --parallel 2 --mix qoder:2,codex:2 <<'EOF' > "$T/sp46par.out" 2> "$T/sp46par.err"
@p1
限流1
@p2
限流2
@p3
限流3
@p4
限流4
EOF
rc=$?
expect '[[ $rc -eq 0 ]] && grep -q "成功=4/4" "$T/sp46par.out"' "--parallel 2 跑 4 路排队后全部完成（rc=$rc）"
par_anchor="$(sed -n 's/^# Spawn 汇总：主话题=\([^ ]*\).*/\1/p' "$T/sp46par.out" | head -1)"
expect 'grep -q "上限 2.*排队等空位" "$PEER_HOME/topics/$par_anchor/spawn-"*.md 2>/dev/null || grep -q "并发上限=2" "$T/sp46par.err"' "--parallel 2 生效且未回退为默认 10"

FAKE_SLEEP=10 PEER_SPAWN_STAGGER=0 "$PEER" spawn codex --timeout 1 --scope S46to <<'EOF' >/dev/null 2>&1
@t1
超时1
@t2
超时2
EOF
expect '[[ $? -eq 5 ]]' "spawn 全路超时应透传退出码 5"

FAKE_MODE=quota PEER_SPAWN_STAGGER=0 "$PEER" spawn claude --scope S46qt <<'EOF' >/dev/null 2>&1
@q1
额度1
EOF
rc=$?; FAKE_MODE=ok
expect '[[ $rc -eq 4 ]]' "spawn 全路额度限流应透传退出码 4（实际 $rc）"

FAKE_MODE=fail PEER_SPAWN_STAGGER=0 "$PEER" spawn dst --scope S46fl <<'EOF' >/dev/null 2>&1
@f1
失败1
EOF
rc=$?; FAKE_MODE=ok
expect '[[ $rc -eq 2 ]]' "spawn 全路普通失败应透传退出码 2（实际 $rc）"

# 46g. 多分支原始打包 merge <b1> <b2>、活跃主话题 --no-ask 零调用归档、跨父话题拦截、以及活跃主话题共存时 --anchor 自动归档
"$PEER" say claude --scope S46m <<<"主线M" >/dev/null 2>&1
m46m="$(cat "$PEER_HOME/current/S46m/claude")"
"$PEER" fork codex --from "$m46m" --scope S46m --name r1 --readonly <<<"只读分支1" >/dev/null 2>&1
"$PEER" fork dst --from "$m46m" --scope S46m --name r2 --readonly <<<"只读分支2" >/dev/null 2>&1
"$PEER" fork claude --from "$m46m" --scope S46m --name r3 --readonly <<<"只读分支3" >/dev/null 2>&1
# 跨父话题合并必须拒绝且不污染 merged
"$PEER" merge "$m46m.b1-r1" "$par_anchor.b1-p1" --scope S46m </dev/null >/dev/null 2>&1
expect '[[ $? -eq 1 && ! -f "$PEER_HOME/topics/$m46m.b1-r1/merged" && ! -f "$PEER_HOME/topics/$par_anchor.b1-p1/merged" ]]' "跨主话题批量 merge 应退出 1 且不写 merged"
# 多分支原始打包合并（无 --digest）：单轮主会话调用合入两路结论
: > "$CALLS"
"$PEER" merge "$m46m.b1-r1" "$m46m.b2-r2" --scope S46m <<<"两路核对无误" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 && $(grep -c "^claude " "$CALLS") -eq 1 ]]' "多分支打包 merge 仅触发 1 轮主会话调用（rc=$rc）"
expect '[[ -f "$PEER_HOME/topics/$m46m.b1-r1/merged" && -f "$PEER_HOME/topics/$m46m.b2-r2/merged" ]] && grep -q "\[批量分支合并\]" "$PEER_HOME/topics/$m46m/transcript.md"' "多分支打包 merge 写入双方结论并标记 merged"
# 活跃主话题上显式 --no-ask：0 轮 LLM 调用本地记档
: > "$CALLS"
"$PEER" merge "$m46m.b3-r3" --scope S46m --digest --no-ask <<<"静默归档r3" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 && ! -s "$CALLS" && -f "$PEER_HOME/topics/$m46m.b3-r3/merged" ]]' "活跃主话题 merge --no-ask 零 LLM 调用完成归档（rc=$rc）"
# 同一作用域已有干净的活跃主话题时，用 spawn --anchor 另起独立探路，merge --unmerged 能自动定位到该 anchor
PEER_SPAWN_STAGGER=0 "$PEER" spawn dst --anchor --scope S46m <<'EOF' > "$T/sp46anc.out" 2>/dev/null
@anc1
独立锚点探路
EOF
anc46="$(sed -n 's/^# Spawn 汇总：主话题=\([^ ]*\).*/\1/p' "$T/sp46anc.out" | head -1)"
"$PEER" merge --unmerged --digest --scope S46m <<<"锚点自动识别归档" >/dev/null 2>&1; rc=$?
expect '[[ $rc -eq 0 && -f "$PEER_HOME/topics/$anc46.b1-anc1/merged" ]]' "活跃主话题无待合并分支时 merge --unmerged 自动归档同作用域下的 --anchor 批次（rc=$rc）"

# 46h. ask --readonly 直接调用校验（含 pi/qoder 透传、opencode 降级提示与非只读不泄露）
: > "$CALLS"
"$PEER" ask ro-claude --agent claude --readonly <<<"只读问claude" >/dev/null 2>&1
"$PEER" ask ro-codex --agent codex --readonly <<<"只读问codex" >/dev/null 2>&1
"$PEER" ask ro-dst --agent dst --readonly <<<"只读问dst" >/dev/null 2>&1
"$PEER" ask ro-pi --agent pi --readonly <<<"只读问pi" >/dev/null 2>&1
"$PEER" ask ro-qoder --agent qoder --readonly <<<"只读问qoder" >/dev/null 2>&1
"$PEER" ask ro-oc --agent opencode --readonly <<<"只读问oc" >/dev/null 2>"$T/ro-oc.err"
expect 'grep -q "^claude .* --disallowedTools Write,Edit,NotebookEdit " "$CALLS" && grep -q "^codex exec .* -s read-only " "$CALLS" && grep -q "^dsh .* --permission-mode read-only " "$CALLS"' "ask --readonly 在 claude/codex/dst 三端均透传只读参数"
expect 'grep -q "^pi -p --mode json --tools read,grep,find,ls " "$CALLS" && grep -q "^qodercli .* --disallowed-tools Write --disallowed-tools Edit --disallowed-tools NotebookEdit" "$CALLS" && grep -q "opencode 暂不支持原生只读沙箱" "$T/ro-oc.err"' "ask --readonly 在 pi/qoder 透传只读参数并在 opencode 明确提示"
# 非只读调用绝不泄露只读参数或提示
: > "$CALLS"
"$PEER" ask rw-pi --agent pi <<<"可写问pi" >/dev/null 2>&1
"$PEER" ask rw-qoder --agent qoder <<<"可写问qoder" >/dev/null 2>&1
"$PEER" ask rw-oc --agent opencode <<<"可写问oc" >/dev/null 2>"$T/rw-oc.err"
expect '! grep -q -- "--tools read,grep,find,ls" "$CALLS" && ! grep -q -- "--disallowed-tools" "$CALLS" && ! grep -q "opencode 暂不支持原生只读沙箱" "$T/rw-oc.err"' "非只读 ask 在 pi/qoder/opencode 不泄露只读参数或提示"

# 46i. fork --readonly 与 spawn 在 pi/qoder/opencode 的全链路透传校验
"$PEER" say claude --scope S46ro <<<"只读主线" >/dev/null 2>&1
m46ro="$(cat "$PEER_HOME/current/S46ro/claude")"
: > "$CALLS"
"$PEER" fork pi --from "$m46ro" --scope S46ro --name fpi --readonly <<<"只读分支pi" >/dev/null 2>&1
"$PEER" fork qoder --from "$m46ro" --scope S46ro --name fqod --readonly <<<"只读分支qoder" >/dev/null 2>&1
"$PEER" fork opencode --from "$m46ro" --scope S46ro --name foc --readonly <<<"只读分支oc" >/dev/null 2>"$T/fork-oc.err"
expect 'grep -q "^pi -p --mode json --tools read,grep,find,ls " "$CALLS" && grep -q "^qodercli -p " "$CALLS" && grep -q -- "--disallowed-tools Write --disallowed-tools Edit --disallowed-tools NotebookEdit" "$CALLS" && grep -q "opencode 暂不支持原生只读沙箱" "$T/fork-oc.err"' "fork --readonly 在 pi/qoder/opencode 全链路透传生效"
: > "$CALLS"
PEER_SPAWN_STAGGER=0 "$PEER" spawn pi -n 2 --scope S46sp1 <<'EOF' >/dev/null 2>&1
@a1
探路pi1
@a2
探路pi2
EOF
PEER_SPAWN_STAGGER=0 "$PEER" spawn qoder -n 2 --scope S46sp2 <<'EOF' >/dev/null 2>&1
@b1
探路qoder1
@b2
探路qoder2
EOF
expect '[[ $(grep -c "^pi -p --mode json --tools read,grep,find,ls " "$CALLS") -eq 2 ]] && [[ $(grep -c "^qodercli -p " "$CALLS") -eq 2 ]] && [[ $(grep -c -- "--disallowed-tools Write --disallowed-tools Edit --disallowed-tools NotebookEdit" "$CALLS") -eq 2 ]]' "spawn pi/qoder 全部只读分支自动启用只读参数"

# 46j. gc 死锁 + 空壳话题边界完整校验：
#   1) 过期空壳+死锁+指针+登记：dry-run 与 --yes 口径完全一致且单趟清零
#   2) 新建(<1天)空壳+死锁：只删死锁，保留空壳目录
#   3) 过期有会话(meta)+死锁：只删死锁，保留话题与 meta
G46J="$T/gc46j"
mkdir -p "$G46J/topics/stale-deadlock/lock" "$G46J/topics/fresh-deadlock/lock" "$G46J/topics/stale-real-deadlock/lock" "$G46J/current/S46J"
echo "999999" > "$G46J/topics/stale-deadlock/lock/pid"
echo "999998" > "$G46J/topics/fresh-deadlock/lock/pid"
echo "999997" > "$G46J/topics/stale-real-deadlock/lock/pid"
printf 'agent=claude\nsession=sid-keep\n' > "$G46J/topics/stale-real-deadlock/meta"
echo "stale-deadlock" > "$G46J/current/S46J/claude"
printf 'stale-deadlock\nstale-real-deadlock\n' > "$G46J/current/S46J/.topics"
old "$G46J/topics/stale-deadlock" "$G46J/topics/stale-real-deadlock" "$G46J/current/S46J"
dry46j="$(PEER_HOME="$G46J" "$PEER" gc 2>&1)"
expect 'grep -q "汇总：死锁 3、空壳话题 1、悬空指针 1、作用域登记 1 条（可删）" <<<"$dry46j"' "gc dry-run 精准区分过期死锁空壳、新空壳与有会话死锁（实际：$(grep 汇总 <<<"$dry46j")）"
run46j="$(PEER_HOME="$G46J" "$PEER" gc --yes 2>&1)"
expect 'grep -q "汇总：死锁 3、空壳话题 1、悬空指针 1、作用域登记 1 条（已删）" <<<"$run46j"' "gc --yes 单趟实际删除数与 dry-run 完全一致（实际：$(grep 汇总 <<<"$run46j")）"
expect '[[ ! -d "$G46J/topics/stale-deadlock" && ! -e "$G46J/current/S46J/claude" ]] && [[ "$(cat "$G46J/current/S46J/.topics")" == "stale-real-deadlock" ]]' "过期死锁空壳及其指针、作用域登记单趟清零"
expect '[[ -d "$G46J/topics/fresh-deadlock" && ! -e "$G46J/topics/fresh-deadlock/lock" ]] && [[ -f "$G46J/topics/stale-real-deadlock/meta" && ! -e "$G46J/topics/stale-real-deadlock/lock" ]]' "新建死锁空壳与有会话死锁仅删锁不误删目录"
after46j="$(PEER_HOME="$G46J" "$PEER" gc 2>&1)"
expect 'grep -q "汇总：死锁 0、空壳话题 0、悬空指针 0、作用域登记 0 条" <<<"$after46j"' "单趟 gc --yes 后再次干跑零残留"

# 47a. state.json 持久化与状态流转（waiting / needs_you / 恢复）
R47="$T/repo47"
mkdir -p "$R47"
git -C "$R47" init -q
git -C "$R47" config user.email "test@example.com"
git -C "$R47" config user.name "Tester"
printf 'hello\n' > "$R47/app.txt"
git -C "$R47" add app.txt && git -C "$R47" commit -q -m "init"

"$PEER" say codex --scope S47a --cwd "$R47" <<<"项目主线初始化" >/dev/null 2>&1
m47="$(cat "$PEER_HOME/current/S47a/codex")"
expect '[[ -f "$PEER_HOME/topics/$m47/state.json" ]]' "say 后自动写入 state.json"
st47a="$(python3 -c 'import json,sys; o=json.load(open(sys.argv[1])); print(o["status"], o["last_rc"], o["turns"], o["project"])' "$PEER_HOME/topics/$m47/state.json")"
r47_real="$(cd "$R47" && pwd -P)"
expect '[[ "$st47a" == "waiting 0 1 $r47_real" ]]' "state.json 记录 waiting、last_rc=0、turns=1 与规范 git 主仓根（实际：$st47a）"

FAKE_MODE=fail "$PEER" ask fail47 --agent codex --cwd "$R47" <<<"触发失败" >/dev/null 2>&1; rc=$?
st47f="$(python3 -c 'import json,sys; o=json.load(open(sys.argv[1])); print(o["status"], o["last_rc"])' "$PEER_HOME/topics/fail47/state.json")"
expect '[[ $rc -eq 2 && "$st47f" == "needs_you 2" ]]' "调用失败后 state.json 记为 needs_you（实际：$st47f）"

# 47b. fork --worktree 托管隔离工作树，不污染主仓
"$PEER" fork codex --from "$m47" --scope S47a --name wt1 --worktree <<<"在隔离 worktree 实现功能" >/dev/null 2>&1; rc=$?
b47_1="$m47.b1-wt1"
wt47_1="$(sed -n 's/^path=//p' "$PEER_HOME/topics/$b47_1/worktree" 2>/dev/null | head -1)"
br47_1="$(sed -n 's/^branch=//p' "$PEER_HOME/topics/$b47_1/worktree" 2>/dev/null | head -1)"
expect '[[ $rc -eq 0 && -d "$wt47_1" && "$wt47_1" == "$PEER_HOME/worktrees/"* && "$br47_1" == "peer/$b47_1" ]]' "fork --worktree 自动在 PEER_HOME/worktrees 下建隔离目录和分支（rc=$rc wt=$wt47_1 br=$br47_1）"
expect '[[ -z "$(git -C "$R47" status --porcelain)" ]]' "托管 worktree 不污染主仓库 git status"
expect 'grep -q "隔离工作树（Worktree）" "$PEER_HOME/topics/$b47_1/transcript.md"' "fork --worktree 自动向分支注入 worktree 提交约定"
g47_1="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["goal"])' "$PEER_HOME/topics/$b47_1/state.json")"
expect '[[ "$g47_1" == "在隔离 worktree 实现功能" ]]' "分支 state.json 的 goal 优先取干净任务原文而非包装提示词（实际：$g47_1）"

# 47c. status --project 跨作用域/跨宿主聚合 + --json（从主仓或 worktree 目录均归并到同一项目）
"$PEER" say codex --scope S47b --cwd "$R47" <<<"另一个宿主会话的话题" >/dev/null 2>&1
m47b="$(cat "$PEER_HOME/current/S47b/codex")"
proj_out="$("$PEER" status --project "$wt47_1" 2>&1)"
expect 'grep -q "$m47" <<<"$proj_out" && grep -q "$m47b" <<<"$proj_out" && grep -q "$b47_1" <<<"$proj_out" && grep -q "fail47" <<<"$proj_out" && grep -q "待介入（needs_you）" <<<"$proj_out"' "status --project 从 worktree 目录也能跨作用域聚合全部项目话题并分组显示"
proj_json="$("$PEER" status --project "$R47" --json 2>&1)"
cnt47j="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(len(d["topics"]))' <<<"$proj_json")"
expect '[[ "$cnt47j" -ge 4 ]]' "status --project --json 返回完整项目话题 JSON（实际：$cnt47j）"

# 47d. merge --check 预检与 merge --land 安全合入并清理 worktree
printf 'dirty\n' > "$wt47_1/uncommitted.txt"
chk_dirty="$("$PEER" merge "$b47_1" --scope S47a --check 2>&1)"; rc_cd=$?
expect '[[ $rc_cd -ne 0 ]] && grep -q "dirty=1" <<<"$chk_dirty"' "worktree 有未提交改动时 merge --check 返回非 0 并标明 dirty=1"
"$PEER" merge "$b47_1" --scope S47a --land >/dev/null 2>&1; rc_ld=$?
expect '[[ $rc_ld -ne 0 && -d "$wt47_1" && ! -f "$PEER_HOME/topics/$b47_1/merged" ]]' "脏 worktree 时 merge --land 拒绝合入并保护现场"

rm -f "$wt47_1/uncommitted.txt"
printf 'feature1\n' > "$wt47_1/feat1.txt"
git -C "$wt47_1" add feat1.txt && git -C "$wt47_1" commit -q -m "add feat1"
chk_ok="$("$PEER" merge "$b47_1" --scope S47a --check 2>&1)"; rc_co=$?
expect '[[ $rc_co -eq 0 ]] && grep -q "ahead=1 dirty=0 check=clean" <<<"$chk_ok"' "干净提交后 merge --check 返回 0 且 check=clean"

"$PEER" merge "$b47_1" --scope S47a --land >/dev/null 2>&1; rc_lo=$?
st47m="$(python3 -c 'import json,sys; o=json.load(open(sys.argv[1])); print(o["status"], o["worktree"])' "$PEER_HOME/topics/$b47_1/state.json")"
expect '[[ $rc_lo -eq 0 && -f "$R47/feat1.txt" && ! -d "$wt47_1" && -f "$PEER_HOME/topics/$b47_1/merged" && -f "$PEER_HOME/topics/$b47_1/transcript.md" && "$st47m" == "merged " ]]' "merge --land 自动 --no-ff 合入、移除 worktree/分支、保留 transcript 并置 state=merged（rc=$rc_lo st=$st47m）"

# 47e. 合并冲突拦截与 drop 防护/--force 清理
"$PEER" fork codex --from "$m47" --scope S47a --name wtconf --worktree <<<"冲突测试分支" >/dev/null 2>&1
b47_c="$m47.b2-wtconf"
wt47_c="$(sed -n 's/^path=//p' "$PEER_HOME/topics/$b47_c/worktree" 2>/dev/null | head -1)"
printf 'branch-change\n' > "$wt47_c/app.txt"
git -C "$wt47_c" add app.txt && git -C "$wt47_c" commit -q -m "branch edit app"
printf 'main-change\n' > "$R47/app.txt"
git -C "$R47" add app.txt && git -C "$R47" commit -q -m "main edit app"

chk_cf="$("$PEER" merge "$b47_c" --scope S47a --check 2>&1)"; rc_cf=$?
expect '[[ $rc_cf -ne 0 ]] && grep -q "CONFLICT" <<<"$chk_cf"' "存在冲突时 merge --check 提前检出 CONFLICT"
"$PEER" merge "$b47_c" --scope S47a --land >/dev/null 2>&1; rc_lcf=$?
expect '[[ $rc_lcf -ne 0 && -z "$(git -C "$R47" status --porcelain)" && -d "$wt47_c" && ! -f "$PEER_HOME/topics/$b47_c/merged" ]]' "冲突时 merge --land 拦截合入且不污染主工作树"

"$PEER" drop "$b47_c" >/dev/null 2>&1; rc_dr1=$?
expect '[[ $rc_dr1 -ne 0 && -d "$wt47_c" ]]' "存在未合并提交时 drop 默认拒绝删除"
"$PEER" drop "$b47_c" --force >/dev/null 2>&1; rc_dr2=$?
st47c="$(python3 -c 'import json,sys; o=json.load(open(sys.argv[1])); print(o["status"], o["worktree"])' "$PEER_HOME/topics/$b47_c/state.json")"
expect '[[ $rc_dr2 -eq 0 && ! -d "$wt47_c" && -f "$PEER_HOME/topics/$b47_c/closed" && -f "$PEER_HOME/topics/$b47_c/transcript.md" && "$st47c" == "closed " ]]' "drop --force 清理 worktree 与分支、标 closed 并保留完整记录（rc=$rc_dr2 st=$st47c）"

# 47f. wait 零轮询回告（--any / --all / needs_you rc=2 / --timeout rc=5）
"$PEER" say codex --scope S47w --cwd "$R47" <<<"wait 主线" >/dev/null 2>&1
m47w="$(cat "$PEER_HOME/current/S47w/codex")"
FAKE_SLEEP=1 "$PEER" fork codex --from "$m47w" --scope S47w --name fast <<<"快任务" >/dev/null 2>&1 &
p_fast=$!
FAKE_SLEEP=5 "$PEER" fork codex --from "$m47w" --scope S47w --name slow <<<"慢任务" >/dev/null 2>&1 &
p_slow=$!
sleep 0.8
w_any="$(PEER_WAIT_POLL=0.2 "$PEER" wait --scope S47w --any 2>&1)"; rc_wa=$?
expect '[[ $rc_wa -eq 0 ]] && grep -q "\[done\]" <<<"$w_any" && grep -q "\[working\]" <<<"$w_any"' "wait --any 在首个分支完成时立即返回并区分 done/working（rc=$rc_wa）"
w_all="$(PEER_WAIT_POLL=0.2 "$PEER" wait --scope S47w --all 2>&1)"; rc_wall=$?
wait "$p_fast" "$p_slow" 2>/dev/null || true
expect '[[ $rc_wall -eq 0 ]] && grep -q "\[done\]" <<<"$w_all" && ! grep -q "\[working\]" <<<"$w_all"' "wait --all 等全部运行分支结束后返回 0（rc=$rc_wall）"

FAKE_SLEEP=1 FAKE_MODE=fail "$PEER" ask wfail47 --agent codex --scope S47wf --cwd "$R47" <<<"会失败的后台任务" >/dev/null 2>&1 &
p_wf=$!
sleep 0.3
w_fail="$(PEER_WAIT_POLL=0.2 "$PEER" wait wfail47 --all 2>&1)"; rc_wf=$?
wait "$p_wf" 2>/dev/null || true
expect '[[ $rc_wf -eq 2 ]] && grep -q "status=needs_you" <<<"$w_fail"' "wait 监测到任务失败时返回退出码 2 并报告 needs_you（rc=$rc_wf）"

FAKE_SLEEP=4 "$PEER" ask wto47 --agent codex --scope S47wt --cwd "$R47" <<<"会超时的等待" >/dev/null 2>&1 &
p_wt=$!
sleep 0.3
PEER_WAIT_POLL=0.2 "$PEER" wait wto47 --all --timeout 1 >/dev/null 2>&1; rc_wto=$?
wait "$p_wt" 2>/dev/null || true
expect '[[ $rc_wto -eq 5 ]]' "wait 超时返回退出码 5（rc=$rc_wto）"

# 47g. 共享看板（board.jsonl）自动留痕 + post / read --since / --json
bd_all="$("$PEER" read "$m47" 2>&1)"
expect 'grep -q "(fork)" <<<"$bd_all" && grep -q "(done)" <<<"$bd_all" && grep -q "(drop)" <<<"$bd_all"' "fork/done/drop 自动写入主话题共享看板 board.jsonl"
seq_p1="$("$PEER" post --topic "$b47_1" --kind decision <<<"接口字段统一用 snake_case" 2>/dev/null)"
expect '[[ "$seq_p1" =~ ^#[0-9]+$ ]]' "从分支 post 自动归入主话题 board.jsonl 并返回 #seq（实际：$seq_p1）"
prev_seq=$(( ${seq_p1#\#} - 1 ))
bd_inc="$("$PEER" read "$m47" --since "$prev_seq" 2>&1)"
expect 'grep -q "接口字段统一用 snake_case" <<<"$bd_inc" && grep -q "显示 1 条" <<<"$bd_inc"' "read --since 精准增量读取新增看板条目"
bd_js="$("$PEER" read "$m47" --since "$prev_seq" --json 2>&1)"
expect 'python3 -c '\''import json,sys; d=json.loads(sys.stdin.read()); assert len(d["entries"])==1 and d["entries"][0]["kind"]=="decision"'\'' <<<"$bd_js"' "read --json 返回合法结构化条目"

# 47h. 从已关闭分支暖继承 fork --inherit <branch>（归属挂在主话题下保持平铺，但上下文继承源分支）
"$PEER" fork codex --inherit "$b47_c" --scope S47a --name inherit1 <<<"接续已关闭冲突分支的思路" >/dev/null 2>&1; rc_inh=$?
b47_inh="$m47.b3-inherit1"
expect '[[ $rc_inh -eq 0 && "$(cat "$PEER_HOME/topics/$b47_inh/parent")" == "$m47" ]]' "从已关闭分支 fork --inherit 成功且归属挂在主话题下保持平铺（rc=$rc_inh）"
expect 'grep -q "冲突测试分支" "$PEER_HOME/topics/$b47_inh/transcript.md"' "fork --inherit 自动继承源分支的上下文记录"

# 47i. verify --cmd 确定性门禁 + --fix 自动打回原持久化会话修复并复验通过
cat > "$BIN/claude_verify_fix" <<'EOF'
#!/usr/bin/env bash
# 占位：在真实测试中复用 fake codex 即可；这里给 fake codex 配合外部文件验证 --fix 回炉
EOF
rm -f "$BIN/claude_verify_fix"
"$PEER" fork codex --from "$m47" --scope S47a --name vfix --worktree <<<"实现待验证模块" >/dev/null 2>&1
b47_vf="$m47.b4-vfix"
wt47_vf="$(sed -n 's/^path=//p' "$PEER_HOME/topics/$b47_vf/worktree" 2>/dev/null | head -1)"
# 第一次验证必然失败（缺少 ok.flag）
"$PEER" verify "$b47_vf" --cmd "test -f ok.flag" --scope S47a >/dev/null 2>&1; rc_vf1=$?
st_vf1="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["status"])' "$PEER_HOME/topics/$b47_vf/state.json")"
expect '[[ $rc_vf1 -eq 2 && "$st_vf1" == "needs_you" ]]' "verify --cmd 失败时返回 2 且 state=needs_you（rc=$rc_vf1 st=$st_vf1）"
# 临时增强 fake codex：收到 [验证未通过，请修复] 时在 cwd 补建 ok.flag，模拟真实持久化会话修复
cp "$BIN/codex" "$BIN/codex.bak47"
cat > "$BIN/codex" <<'EOF'
#!/usr/bin/env bash
msg="${@: -1}"
if grep -q "验证未通过，请修复" <<<"$msg"; then
  printf 'fixed\n' > "$PWD/ok.flag"
fi
exec "$0.bak47" "$@"
EOF
chmod +x "$BIN/codex"
t_before="$(ls "$PEER_HOME/topics/$b47_vf/raw" | grep -c '\.log$')"
vout_fix="$("$PEER" verify "$b47_vf" --cmd "test -f ok.flag" --fix 1 --scope S47a 2>&1)"; rc_vf2=$?
mv "$BIN/codex.bak47" "$BIN/codex"
t_after="$(ls "$PEER_HOME/topics/$b47_vf/raw" | grep -c '\.log$')"
st_vf2="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["status"])' "$PEER_HOME/topics/$b47_vf/state.json")"
expect '[[ $rc_vf2 -eq 0 && "$st_vf2" == "verified" && -f "$wt47_vf/ok.flag" && $t_after -eq $((t_before + 1)) ]]' "verify --fix 自动打回原持久化会话修复并复验通过，状态置 verified（rc=$rc_vf2 st=$st_vf2 turns=$t_before->$t_after）"

# 47j. verify --review 独立只读复核（PASS / FAIL 解析 + 只读参数透传 + 不污染原话题 turns）
cp "$BIN/codex" "$BIN/codex.bak47r"
cat > "$BIN/codex" <<'EOF'
#!/usr/bin/env bash
echo "codex-rev $*" >> "$CALLS"
if [[ "${FAKE_VERDICT:-PASS}" == "PASS" ]]; then
  echo '{"type":"thread.started","thread_id":"01a2120a-9999-8888-7777-666655554444"}'
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"VERDICT: PASS\n- 代码与测试均符合目标"}}'
else
  echo '{"type":"thread.started","thread_id":"01a2120a-9999-8888-7777-666655554445"}'
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"VERDICT: FAIL\n- 缺少边界检查"}}'
fi
EOF
chmod +x "$BIN/codex"
: > "$CALLS"
t_r0="$(ls "$PEER_HOME/topics/$b47_vf/raw" | grep -c '\.log$')"
FAKE_VERDICT=PASS "$PEER" verify "$b47_vf" --review codex --scope S47a >/dev/null 2>&1; rc_rv1=$?
t_r1="$(ls "$PEER_HOME/topics/$b47_vf/raw" | grep -c '\.log$')"
expect '[[ $rc_rv1 -eq 0 && $t_r1 -eq $t_r0 ]] && grep -q "codex-rev exec .* -s read-only " "$CALLS"' "verify --review 独立只读复核 PASS 返回 0、透传 read-only 且不污染原话题 turns"
FAKE_VERDICT=FAIL "$PEER" verify "$b47_vf" --review codex --scope S47a >/dev/null 2>&1; rc_rv2=$?
mv "$BIN/codex.bak47r" "$BIN/codex"
expect '[[ $rc_rv2 -eq 2 ]]' "verify --review 独立只读复核 FAIL 返回退出码 2（rc=$rc_rv2）"

# === 48. SQLite WAL 共享黑板（board.db）、原子任务池、50 并发压测与 25 路多轮 discuss ===
echo "--- 48. SQLite WAL 黑板 + 原子 task 池 + 50 并发压测 + 25 路 discuss ---"

# 48a. 完整多行长文不截断 + --seq / --kind / --reply-to / --task / --compact
"$PEER" new qoder --scope S48 <<<"建黑板主话题" >/dev/null 2>&1
m48="$(cat "$PEER_HOME/current/S48/qoder")"
long_math="$(python3 -c 'print("定理证明：\n" + "\n".join(f"Step {i}: x_{i}^2 + y_{i}^2 = z_{i}^2" for i in range(1, 120)) + "\nQED_END_MARKER")')"
seq_long="$("$PEER" post --topic "$m48" --kind lemma <<<"$long_math" 2>/dev/null)"
seq_long_num="${seq_long#\#}"
read_full="$("$PEER" read "$m48" --seq "$seq_long_num")"
read_cmp="$("$PEER" read "$m48" --compact --kind lemma)"
expect '[[ -f "$PEER_HOME/topics/$m48/board.db" && -f "$PEER_HOME/topics/$m48/board.jsonl" ]]' "post 自动创建 SQLite WAL board.db 并镜像 board.jsonl"
expect 'grep -q "QED_END_MARKER" <<<"$read_full" && [[ $(printf "%s\n" "$read_full" | wc -l) -gt 100 ]]' "board.db 完整保留 3KB+ 多行公式长文不截断、不压平换行"
expect 'grep -q "(lemma)" <<<"$read_cmp" && [[ $(printf "%s\n" "$read_cmp" | wc -l) -le 3 ]]' "read --compact --kind lemma 输出紧凑单行索引"

# 48b. task 生命周期：add / claim / split / done / refute / reopen / list / show + tasks.json 镜像
t1_raw="$("$PEER" task add "证明引理 A" --topic "$m48" <<<"构造细节" 2>/dev/null)"
t1="${t1_raw#T#}"
expect '[[ "$t1" =~ ^[0-9]+$ && -f "$PEER_HOME/topics/$m48/tasks.json" ]]' "task add 创建任务并同步镜像 tasks.json（$t1_raw）"
claim_out="$("$PEER" task claim "$t1" --topic "$m48" --owner worker-1 2>&1)"; rc_cl1=$?
"$PEER" task claim "$t1" --topic "$m48" --owner worker-2 >/dev/null 2>&1; rc_cl2=$?
expect '[[ $rc_cl1 -eq 0 && $rc_cl2 -eq 10 ]]' "task claim 原子互斥：首抢成功(0)，次抢被拒(10)"
split_ids="$("$PEER" task split "$t1" --topic "$m48" --sub "子情况 1|n 为偶数" --sub "子情况 2|n 为奇数" 2>/dev/null)"
read -r sub_a sub_b <<<"$split_ids"
expect '[[ "$sub_a" =~ ^[0-9]+$ && "$sub_b" =~ ^[0-9]+$ ]]' "task split 将父任务拆成 2 个子任务（$split_ids）"
"$PEER" task done "$sub_a" --topic "$m48" --owner worker-1 <<<"偶数已证" >/dev/null 2>&1
"$PEER" task refute "$sub_b" --topic "$m48" --owner worker-2 <<<"奇数找到反例 n=7" >/dev/null 2>&1
tl_out="$("$PEER" task list "$m48")"
expect 'grep -q "T#${t1} \[split\]" <<<"$tl_out" && grep -q "T#${sub_a} \[proved\]" <<<"$tl_out" && grep -q "T#${sub_b} \[refuted\]" <<<"$tl_out"' "task list 正确展示 split / proved / refuted 状态与树关系"
"$PEER" task reopen "$sub_b" --topic "$m48" <<<"需补界" >/dev/null 2>&1
expect '"$PEER" task list "$m48" --status open | grep -q "T#${sub_b} \[open\]"' "task reopen 可把任务重新放回 open 池"

# 48c. 50 并发写 + 30 并发原子抢 10 个任务风暴压测
"$PEER" new qoder --scope S48s <<<"建压测主话题" >/dev/null 2>&1
m48s="$(cat "$PEER_HOME/current/S48s/qoder")"
i=1
while [[ $i -le 10 ]]; do
  "$PEER" task add "并发子题 $i" --topic "$m48s" </dev/null >/dev/null 2>&1
  i=$((i + 1))
done
mkdir -p "$T/storm48"
spids=()
i=1
while [[ $i -le 50 ]]; do
  (
    "$PEER" post --topic "$m48s" --from "w${i}" --kind idea <<<"并发帖 ${i}" >"$T/storm48/p_${i}.out" 2>"$T/storm48/p_${i}.err"
  ) &
  spids+=("$!")
  i=$((i + 1))
done
cpids=()
i=1
while [[ $i -le 30 ]]; do
  (
    "$PEER" task claim --topic "$m48s" --owner "claimer-${i}" --json >"$T/storm48/c_${i}.out" 2>"$T/storm48/c_${i}.err"
    echo $? > "$T/storm48/c_${i}.rc"
  ) &
  cpids+=("$!")
  i=$((i + 1))
done
p_ok=0
for pid in "${spids[@]}"; do wait "$pid" && p_ok=$((p_ok + 1)); done
for pid in "${cpids[@]}"; do wait "$pid" || true; done
c_ok="$(grep -l '^0$' "$T/storm48"/c_*.rc | wc -l | tr -d ' ')"
c_uniq="$(python3 -c 'import glob,json,sys; ids=[json.load(open(f))["id"] for f in glob.glob(sys.argv[1]) if open(f).read().strip()]; print(len(set(ids)), len(ids))' "$T/storm48/c_*.out")"
p_cnt="$("$PEER" read "$m48s" --kind idea --json | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["entries"]))')"
expect '[[ $p_ok -eq 50 && $p_cnt -eq 50 ]]' "50 并发同时 post 零丢写、零 SQLite 锁报错（ok=$p_ok db=$p_cnt）"
expect '[[ "$c_ok" == "10" && "$c_uniq" == "10 10" ]]' "30 并发原子抢 10 个任务：恰好 10 个唯一赢家、零重复认领（ok=$c_ok uniq=$c_uniq）"

# 48d. 子进程环境注入 PEER_BIN / PEER_ROOT_TOPIC / PEER_TOPIC，子 Agent 零参数直写黑板
cp "$BIN/qodercli" "$BIN/qodercli.bak48"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
# 模拟子 Agent 在自身执行中直接用环境变量读写黑板
if [[ -n "${PEER_BIN:-}" && -n "${PEER_ROOT_TOPIC:-}" && -n "${PEER_TOPIC:-}" ]]; then
  bash "$PEER_BIN" post --kind idea <<<"env-injected from ${PEER_TOPIC}" >/dev/null 2>&1 || true
fi
exec "$0.bak48" "$@"
EOF
chmod +x "$BIN/qodercli"
"$PEER" fork qoder --from "$m48" --name envcheck --scope S48 <<<"测注入" >/dev/null 2>&1
mv "$BIN/qodercli.bak48" "$BIN/qodercli"
expect '"$PEER" read "$m48" --kind idea | grep -q "env-injected from ${m48}.b1-envcheck"' "fork 自动注入 PEER_BIN/PEER_ROOT_TOPIC/PEER_TOPIC，子进程免传参数直写主黑板"

# 48e. 25 路高并发多轮 discuss（跨轮持久会话 + 增量看板同步 + 收敛提前停机 + --verify）
cp "$BIN/qodercli" "$BIN/qodercli.bak48d"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
msg=""
prev=""
for a in "$@"; do
  if [[ "$prev" == "-p" ]]; then msg="$a"; fi
  prev="$a"
done
if [[ -n "${PEER_BIN:-}" && -n "${PEER_ROOT_TOPIC:-}" ]]; then
  first_line="${msg%%$'\n'*}"
  if [[ "$first_line" == *"· 第 1/"* ]]; then
    bash "$PEER_BIN" post --kind idea <<<"R1-discovery by ${PEER_TOPIC}" >/dev/null 2>&1 || true
  else
    # 第 2 轮检查是否收到了第 1 轮动态，并由 b1 发出收敛信号
    seen="no"
    [[ "$msg" == *"R1-discovery"* ]] && seen="yes"
    bash "$PEER_BIN" post --kind critique <<<"R2-saw-R1=${seen} by ${PEER_TOPIC}" >/dev/null 2>&1 || true
    if [[ "${PEER_TOPIC:-}" == *.b1-* && "${FAKE_CONVERGE:-}" == "1" ]]; then
      bash "$PEER_BIN" post --kind converge <<<"FINAL_PROOF_OK" >/dev/null 2>&1 || true
    fi
  fi
fi
exec "$0.bak48d" "$@"
EOF
chmod +x "$BIN/qodercli"
d_out="$(FAKE_CONVERGE=1 PEER_DISCUSS_STAGGER=0 "$PEER" discuss qoder -n 25 --rounds 3 --parallel 25 --scope S48d --verify "echo VERIFY_GREEN" <<<"25 路数学黑板压测题" 2>"$T/d48.err")"; rc_d48=$?
mv "$BIN/qodercli.bak48d" "$BIN/qodercli"
d_root="$(sed -n 's/.*主话题=\([^ ]*\).*/\1/p' "$T/d48.err" | head -n 1)"
d_b1_turns="$(ls "$PEER_HOME/topics/${d_root}.b1-p01/raw" 2>/dev/null | grep -c '\.log$')"
d_ideas="$("$PEER" read "$d_root" --kind idea --json | python3 -c 'import json,sys; print(len(json.load(sys.stdin)["entries"]))')"
d_crits="$("$PEER" read "$d_root" --kind critique --json | python3 -c 'import json,sys; print(sum(1 for e in json.load(sys.stdin)["entries"] if "R2-saw-R1=yes" in e["body"]))')"
expect '[[ $rc_d48 -eq 0 && -n "$d_root" ]]' "25 路 discuss 成功完成（root=$d_root rc=$rc_d48）"
expect '[[ $d_ideas -eq 25 && $d_crits -eq 25 && $d_b1_turns -eq 2 ]]' "25 路持久化分支全部完成 2 轮且 R2 全员收到 R1 增量看板（ideas=$d_ideas r2_saw=$d_crits b1_turns=$d_b1_turns）"
expect 'grep -q "在第 2 轮达成收敛并通过验证命令" "$T/d48.err" && grep -q "提前收敛：第 2 轮" <<<"$d_out"' "discuss 收到 converge 并通过 --verify 后在第 2 轮提前收口（未空跑第 3 轮）"

# 48f. task done 强制执行 verify_cmd 硬门禁 + verify_cwd 防绕过（未过拒标完成、通过放行）
mkdir -p "$T/vgate48" "$T/vgate48_fake"
touch "$T/vgate48_fake/pass.flag"
tv_raw="$("$PEER" task add "硬门禁子任务" --topic "$m48" --verify-cmd "test -f pass.flag && echo GATE_OK" --verify-cwd "$T/vgate48" </dev/null 2>/dev/null)"
tv_id="${tv_raw#T#}"
"$PEER" task claim "$tv_id" --topic "$m48" --owner worker-gate >/dev/null 2>&1
vg_err="$("$PEER" task done "$tv_id" --topic "$m48" --owner worker-gate --cwd "$T/vgate48_fake" <<<"试图换假目录绕过" 2>&1)"; rc_vg1=$?
expect '[[ $rc_vg1 -eq 2 ]] && grep -q "拒绝标记完成" <<<"$vg_err"' "task done 锁定 verify_cwd 防绕过：假目录无法骗过门禁（rc=$rc_vg1）"
expect '"$PEER" task list "$m48" --status claimed | grep -q "T#${tv_id} \[claimed\]"' "verify_cmd 失败后任务仍保持 claimed 状态不被假完成"
expect '"$PEER" read "$m48" --kind verify --task "$tv_id" | grep -q "FAIL"' "verify_cmd 失败记录自动写入看板供同伴排查"
touch "$T/vgate48/pass.flag"
vg_ok="$("$PEER" task done "$tv_id" --topic "$m48" --owner worker-gate <<<"已补齐产物" 2>&1)"; rc_vg2=$?
expect '[[ $rc_vg2 -eq 0 ]] && "$PEER" task list "$m48" --status proved | grep -q "T#${tv_id} \[proved\]"' "真目录补齐产物后 verify_cmd 通过，task done 放行并标记 proved（rc=$rc_vg2）"
expect '"$PEER" read "$m48" --task "$tv_id" | grep -q "verify PASS"' "verify_cmd 通过证据自动写入看板帖子"

# 48g. task done verify_cmd TOCTOU 防护：验证窗口内被并发 refute 拒绝覆写为 proved
tr_raw="$("$PEER" task add "TOCTOU 竞态测试" --topic "$m48" --verify-cmd "sleep 1 && echo OK" --verify-cwd "$T/vgate48" </dev/null 2>/dev/null)"
tr_id="${tr_raw#T#}"
"$PEER" task claim "$tr_id" --topic "$m48" --owner worker-slow >/dev/null 2>&1
"$PEER" task done "$tr_id" --topic "$m48" --owner worker-slow <<<"迟到完成" >"$T/toctou.out" 2>"$T/toctou.err" &
pid_toctou=$!
sleep 0.3
"$PEER" task refute "$tr_id" --topic "$m48" --owner worker-critic <<<"发现反例" >/dev/null 2>&1
rc_toctou=0; wait "$pid_toctou" || rc_toctou=$?
expect '[[ $rc_toctou -eq 10 ]] && "$PEER" task list "$m48" --status refuted | grep -q "T#${tr_id} \[refuted\]"' "task done TOCTOU 防护：验证窗口内被 refute 后拒绝覆盖（rc=$rc_toctou）"

# 48h. discuss 复用 --from 旧话题时不误判历史 converge 为本轮收敛
"$PEER" post --topic "$m48" --kind converge <<<"OLD_CONVERGE" >/dev/null 2>&1
PEER_DISCUSS_STAGGER=0 "$PEER" discuss qoder -n 2 --rounds 2 --parallel 2 --from "$m48" --scope S48h <<<"复用旧话题第二轮测试" >"$T/d48h.out" 2>"$T/d48h.err"
expect 'grep -q "第 2/2 轮完成" "$T/d48h.err" && ! grep -q "提前收敛" "$T/d48h.out"' "discuss --from 忽略早于本次契约的历史 converge，正常跑完 2 轮"

# 48i. verify --review --fix 不泄漏 PEER_READONLY，且连续 2 轮相同报错自动熔断
cp "$BIN/codex" "$BIN/codex.bak48i"
cat > "$BIN/codex" <<'EOF'
#!/usr/bin/env bash
echo "codex48i ro=${PEER_READONLY:-} args=$*" >> "$CALLS"
if [[ "$*" == *" resume "* ]]; then
  echo '{"type":"thread.started","thread_id":"01a2120a-4848-4848-4848-000000000002"}'
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"fixed attempt"}}'
else
  echo '{"type":"thread.started","thread_id":"01a2120a-4848-4848-4848-000000000002"}'
  echo '{"type":"item.completed","item":{"type":"agent_message","text":"VERDICT: FAIL\n- same root cause"}}'
fi
EOF
chmod +x "$BIN/codex"
: > "$CALLS"
"$PEER" new codex --scope S48i --cwd "$T/vgate48" <<<"建验证主话题" >/dev/null 2>&1
m48i="$(cat "$PEER_HOME/current/S48i/codex")"
: > "$CALLS"
v48i_out="$("$PEER" verify "$m48i" --review codex --fix 3 --scope S48i 2>"$T/v48i.err")"; rc_v48i=$?
mv "$BIN/codex.bak48i" "$BIN/codex"
fix_calls="$(grep -c ' resume ' "$CALLS" || true)"
fix_leaked_ro="$(grep ' resume ' "$CALLS" | grep -c 'ro=1\|-s read-only' || true)"
expect '[[ $rc_v48i -eq 2 && $fix_leaked_ro -eq 0 ]]' "verify --review --fix 修复轮未泄漏 PEER_READONLY（leaked=$fix_leaked_ro）"
expect '[[ $fix_calls -eq 1 ]] && grep -q "自动熔断" "$T/v48i.err"' "verify --fix 连续 2 轮相同报错提前熔断（fix_calls=$fix_calls < 3）"

# 48j. 多分支 merge --land 分支间冲突中途失败时，已合入分支即时落盘 merged，冲突分支保留 worktree
R48J="$T/repo48j"
mkdir -p "$R48J"
git -C "$R48J" init -q && git -C "$R48J" config user.email t@t && git -C "$R48J" config user.name t
printf 'base\n' > "$R48J/shared.txt"
git -C "$R48J" add shared.txt && git -C "$R48J" commit -qm init
"$PEER" new qoder --scope S48j --cwd "$R48J" <<<"建冲突合入主话题" >/dev/null 2>&1
m48j="$(cat "$PEER_HOME/current/S48j/qoder")"
"$PEER" fork qoder --from "$m48j" --name c1 --worktree --scope S48j <<<"改共享文件1" >/dev/null 2>&1
"$PEER" fork qoder --from "$m48j" --name c2 --worktree --scope S48j <<<"改共享文件2" >/dev/null 2>&1
b48j_1="$(sed -n '1p' "$PEER_HOME/topics/$m48j/branches")"
b48j_2="$(sed -n '2p' "$PEER_HOME/topics/$m48j/branches")"
wt48j_1="$(grep '^path=' "$PEER_HOME/topics/$b48j_1/worktree" | cut -d= -f2-)"
wt48j_2="$(grep '^path=' "$PEER_HOME/topics/$b48j_2/worktree" | cut -d= -f2-)"
printf 'from-c1\n' > "$wt48j_1/shared.txt" && git -C "$wt48j_1" add shared.txt && git -C "$wt48j_1" commit -qm c1
printf 'from-c2\n' > "$wt48j_2/shared.txt" && git -C "$wt48j_2" add shared.txt && git -C "$wt48j_2" commit -qm c2
"$PEER" merge "$b48j_1" "$b48j_2" --land --no-ask --scope S48j >/dev/null 2>"$T/m48j.err"; rc_m48j=$?
expect '[[ $rc_m48j -eq 1 && -f "$PEER_HOME/topics/$b48j_1/merged" && ! -f "$PEER_HOME/topics/$b48j_2/merged" && -d "$wt48j_2" ]]' "多分支 merge --land 半途冲突时：先合入分支补记 merged，冲突分支保留 worktree（rc=$rc_m48j）"

# 48k. verify --protect 拦截对受保护验收路径的篡改（且使用 path.relpath 边界不误伤 tests-backup）
R48K="$T/repo48k"
mkdir -p "$R48K/tests" "$R48K/tests-backup"
git -C "$R48K" init -q && git -C "$R48K" config user.email t@t && git -C "$R48K" config user.name t
printf 'assert True\n' > "$R48K/tests/test_ok.py"
printf 'bak\n' > "$R48K/tests-backup/note.txt"
git -C "$R48K" add . && git -C "$R48K" commit -qm init
"$PEER" new qoder --scope S48k --cwd "$R48K" <<<"受保护测试主话题" >/dev/null 2>&1
m48k="$(cat "$PEER_HOME/current/S48k/qoder")"
printf 'updated bak\n' > "$R48K/tests-backup/note.txt"
"$PEER" verify "$m48k" --protect tests --cmd "echo CMD_OK" --scope S48k >/dev/null 2>&1; rc_pr1=$?
expect '[[ $rc_pr1 -eq 0 ]]' "verify --protect tests 不误伤前缀相似目录 tests-backup（rc=$rc_pr1）"
printf 'assert True # weakened\n' > "$R48K/tests/test_ok.py"
pr_out="$("$PEER" verify "$m48k" --protect tests --cmd "echo SHOULD_NOT_PASS" --scope S48k 2>&1)"; rc_pr2=$?
expect '[[ $rc_pr2 -eq 2 ]] && grep -q "受保护验收路径被修改" <<<"$pr_out"' "verify --protect tests 硬拦截对 tests/test_ok.py 的篡改（rc=$rc_pr2）"

# 48l. verify --rubric 将开放任务核查细则（含 @文件）注入独立评审提示词
printf -- '- 结论必须附文件行号\n- 需列出回滚方案\n' > "$T/rubric48l.md"
cp "$BIN/codex" "$BIN/codex.bak48l"
cat > "$BIN/codex" <<'EOF'
#!/usr/bin/env bash
echo "codex48l $*" >> "$CALLS"
echo '{"type":"thread.started","thread_id":"01a2120a-4848-4848-4848-000000000048"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"VERDICT: PASS\n- 全部细则通过"}}'
EOF
chmod +x "$BIN/codex"
: > "$CALLS"
"$PEER" verify "$m48k" --review codex --rubric "@$T/rubric48l.md" --scope S48k >/dev/null 2>&1; rc_rb=$?
mv "$BIN/codex.bak48l" "$BIN/codex"
expect '[[ $rc_rb -eq 0 ]] && grep -q "需列出回滚方案" "$CALLS"' "verify --rubric @文件将原子核查细则注入独立只读评审（rc=$rc_rb）"

# 48m. --offline 物理隔离：封锁 curl/search-router 并设置本地断网代理，不影响主进程恢复
cp "$BIN/qodercli" "$BIN/qodercli.bak48m"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
curl_rc=0; curl --version >/dev/null 2>&1 || curl_rc=$?
echo "OFFLINE_PROBE hp=${http_proxy:-} np=${NO_PROXY:-} curl_rc=${curl_rc}" >> "$CALLS"
exec "$0.bak48m" "$@"
EOF
chmod +x "$BIN/qodercli"
: > "$CALLS"
"$PEER" fork qoder --from "$m48k" --name off1 --offline --scope S48k <<<"测离线" >/dev/null 2>&1; rc_off=$?
mv "$BIN/qodercli.bak48m" "$BIN/qodercli"
expect '[[ $rc_off -eq 0 ]] && grep -q "hp=http://127.0.0.1:1 np=127.0.0.1,localhost curl_rc=1" "$CALLS"' "fork --offline 生效：代理封网 + curl 拦截（rc=$rc_off）"

echo "--- 49. peercore 事件驱动编排（DAG 自动解锁 + reply_to 热唤醒 + --mode team/swarm + fork_meta）---"

# 49a. 非法 --mode 被拒绝
"$PEER" discuss qoder --async --mode bogus -n 2 --scope S49a <<<"测非法模式" >"$T/d49a.out" 2>"$T/d49a.err"; rc_49a=$?
expect '[[ $rc_49a -eq 1 ]] && grep -q -- "--mode" "$T/d49a.err"' "discuss --mode 非法值被拦截（rc=$rc_49a）"

# 49b. --async --mode team：DAG T#1->T#2 自动解锁 + reply_to 信箱热唤醒 + 组长单次合成 + fork_meta 持久化
R49="$T/repo49"
mkdir -p "$R49"
"$PEER" new qoder --scope S49b --cwd "$R49" <<<"建 peercore 编排主话题" >/dev/null 2>&1
m49b="$(cat "$PEER_HOME/current/S49b/qoder")"
t49_1="$("$PEER" task add --topic "$m49b" --title "Build core" <<<"实现核心" | grep -oE 'T#[0-9]+' | head -n1 | tr -d 'T#')"
t49_2="$("$PEER" task add --topic "$m49b" --title "Review core" --after "$t49_1" <<<"审查核心" | grep -oE 'T#[0-9]+' | head -n1 | tr -d 'T#')"
cp "$BIN/qodercli" "$BIN/qodercli.bak49"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
msg=""
prev=""
for a in "$@"; do
  if [[ "$prev" == "-p" ]]; then msg="$a"; fi
  prev="$a"
done
echo "Q49: $(printf '%s' "$msg" | head -n1)" >> "$CALLS"
if [[ "$msg" == *"当前认领任务 T#${T49_1}"* ]]; then
  pseq="$("$PEER_BIN" post --topic "$M49B" --kind finding --task "$T49_1" <<<"T1 core done" | grep -oE '#[0-9]+' | head -n1 | tr -d '#')"
  printf '%s\n' "$pseq" > "$T49_SEQFILE"
  "$PEER_BIN" task done "$T49_1" --topic "$M49B" <<<"T1 proved" >/dev/null 2>&1
  echo "T1_OK"
elif [[ "$msg" == *"当前认领任务 T#${T49_2}"* ]]; then
  pseq="$(cat "$T49_SEQFILE" 2>/dev/null || echo 1)"
  "$PEER_BIN" post --topic "$M49B" --kind critique --reply-to "$pseq" --task "$T49_2" <<<"please fix edge case" >/dev/null 2>&1
  "$PEER_BIN" task done "$T49_2" --topic "$M49B" <<<"T2 proved" >/dev/null 2>&1
  echo "T2_OK"
elif [[ "$msg" == *"信箱热唤醒"* ]]; then
  echo "MAIL_WAKE_OK" >> "$CALLS"
  "$PEER_BIN" post --topic "$M49B" --kind ack <<<"edge case addressed" >/dev/null 2>&1
  echo "MAIL_REPLIED"
elif [[ "$msg" == *"组长静默收敛合成"* ]]; then
  echo "LEAD_SYNTH_OK" >> "$CALLS"
  "$PEER_BIN" post --topic "$M49B" --kind converge <<<"all tasks verified and converged" >/dev/null 2>&1
  echo "CONVERGED"
else
  echo "FALLBACK_OK"
fi
EOF
chmod +x "$BIN/qodercli"
: > "$CALLS"
T49_SEQFILE="$T/t49.seq" M49B="$m49b" T49_1="$t49_1" T49_2="$t49_2" PEER_BIN="$PEER" PEER_DISCUSS_STAGGER=0 \
  "$PEER" discuss qoder --from "$m49b" --cwd "$R49" --async --mode team --readonly --rounds 4 --parallel 3 --scope S49b \
  <<<$'@lead\n协调收口\n@dev\n实现\n@rev\n审查\n' >"$T/d49b.out" 2>"$T/d49b.err"; rc_49b=$?
mv "$BIN/qodercli.bak49" "$BIN/qodercli"
expect '[[ $rc_49b -eq 0 ]] && grep -q "MAIL_WAKE_OK" "$CALLS" && grep -q "LEAD_SYNTH_OK" "$CALLS"' "peercore --async --mode team：DAG 自动解锁 + reply_to 热唤醒 + 组长单次合成（rc=$rc_49b）"
expect 'grep -q "mode=readonly" "$PEER_HOME/topics/${m49b}.b1-lead/fork_meta" && grep -q "readonly=1" "$PEER_HOME/topics/${m49b}.b1-lead/fork_meta"' "discuss 分支自动持久化 fork_meta（mode=readonly）"
expect '"$PEER" task list "$m49b" --status proved | grep -q "T#${t49_1}" && "$PEER" task list "$m49b" --status proved | grep -q "T#${t49_2}"' "DAG 任务 T#${t49_1} 与下游 T#${t49_2} 均自动完成为 proved"

# 49c. --async --mode swarm：上游 refute 自动传播下游证伪且 0 组长合成
"$PEER" new qoder --scope S49c --cwd "$R49" <<<"建 swarm 证伪主话题" >/dev/null 2>&1
m49c="$(cat "$PEER_HOME/current/S49c/qoder")"
s49_1="$("$PEER" task add --topic "$m49c" --title "Root Spec" <<<"验证前提" | grep -oE 'T#[0-9]+' | head -n1 | tr -d 'T#')"
s49_2="$("$PEER" task add --topic "$m49c" --title "Downstream" --after "$s49_1" <<<"下游任务" | grep -oE 'T#[0-9]+' | head -n1 | tr -d 'T#')"
cp "$BIN/qodercli" "$BIN/qodercli.bak49c"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
msg=""
prev=""
for a in "$@"; do
  if [[ "$prev" == "-p" ]]; then msg="$a"; fi
  prev="$a"
done
if [[ "$msg" == *"组长静默收敛合成"* ]]; then
  echo "UNEXPECTED_LEAD" >> "$CALLS"
fi
if [[ "$msg" == *"当前认领任务 T#${S49_1}"* ]]; then
  "$PEER_BIN" task refute "$S49_1" --topic "$M49C" <<<"spec impossible" >/dev/null 2>&1
  echo "REFUTED_ROOT"
else
  echo "SWARM_OK"
fi
EOF
chmod +x "$BIN/qodercli"
: > "$CALLS"
M49C="$m49c" S49_1="$s49_1" PEER_BIN="$PEER" PEER_DISCUSS_STAGGER=0 \
  "$PEER" discuss qoder --from "$m49c" --cwd "$R49" --async --mode swarm --rounds 2 --parallel 2 --scope S49c \
  <<<$'@a\n工蜂A\n@b\n工蜂B\n' >"$T/d49c.out" 2>"$T/d49c.err"; rc_49c=$?
mv "$BIN/qodercli.bak49c" "$BIN/qodercli"
expect '[[ $rc_49c -eq 0 ]] && ! grep -q "UNEXPECTED_LEAD" "$CALLS" && "$PEER" task list "$m49c" --status refuted | grep -q "T#${s49_2}"' "peercore --async --mode swarm：0 组长合成且上游 refute 自动传播下游 T#${s49_2}（rc=$rc_49c）"

echo "--- 50. 声明式 DAG 图编排（assignee 亲和 + 混合沙盒 + 上游 worktree 直注 + 负面校验）---"
# 50a. task add --assignee @impl 规范化、文本视图渲染与 --tag / PEER_TAG 亲和抢单
"$PEER" new qoder --scope S50a --cwd "$R49" <<<"建亲和主话题" >/dev/null 2>&1
m50a="$(cat "$PEER_HOME/current/S50a/qoder")"
t50_a="$("$PEER" task add --topic "$m50a" --assignee "@impl" --title "Assigned Impl" <<<"只给 impl" | grep -oE 'T#[0-9]+' | head -n1 | tr -d 'T#')"
expect '"$PEER" task list "$m50a" | grep -q -- "->@impl" && "$PEER" task show "$t50_a" --topic "$m50a" | grep -q "assignee: @impl"' "task list/show 文本视图渲染规范化后的 assignee（剥除前导 @）"
"$PEER" task claim "$t50_a" --topic "$m50a" --owner w-rev --tag rev >/dev/null 2>&1; rc_50wrong=$?
expect '[[ $rc_50wrong -eq 10 ]]' "非指派角色显式抢单被拒绝（rc=$rc_50wrong）"
PEER_TAG=impl "$PEER" task claim --topic "$m50a" --owner w-impl >/dev/null 2>&1; rc_50ok=$?
expect '[[ $rc_50ok -eq 0 ]] && "$PEER" task list "$m50a" --status claimed | grep -q "T#${t50_a}"' "匹配 PEER_TAG=impl 的成员成功认领指派任务（rc=$rc_50ok）"

# 50b. 声明式混合沙盒 DAG（无需 --async，自动切事件驱动；末位 @lead + 节点 verify + 上游 worktree 直注）
R50="$T/repo50"
mkdir -p "$R50"
git -C "$R50" init -q
git -C "$R50" config user.email "test@example.com"
git -C "$R50" config user.name "Tester"
printf 'init\n' > "$R50/app.txt"
git -C "$R50" add app.txt && git -C "$R50" commit -q -m "init"

cp "$BIN/qodercli" "$BIN/qodercli.bak50"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
msg=""
prev=""
for a in "$@"; do
  if [[ "$prev" == "-p" ]]; then msg="$a"; fi
  prev="$a"
done
echo "EXEC:${PEER_TAG:-none}" >> "$CALLS"
if [[ "${PEER_TAG:-}" == "impl" ]]; then
  printf 'ok\n' > dag50.ok
  echo "IMPL_COMMIT_50"
elif [[ "${PEER_TAG:-}" == "review" ]]; then
  if [[ "$msg" == *"## 上游依赖产物"* && "$msg" == *"worktree:"* && "$msg" == *"IMPL_COMMIT_50"* ]]; then
    echo "UPSTREAM_HANDOFF_OK" >> "$CALLS"
  fi
  echo "REVIEW_PASS_50"
elif [[ "${PEER_TAG:-}" == "lead" && "$msg" == *"组长静默收敛合成"* ]]; then
  echo "LEAD_50_OK" >> "$CALLS"
  "$PEER_BIN" post --kind converge <<<"dag50 converged" >/dev/null 2>&1
  echo "CONVERGED_50"
else
  echo "AUDIT_OK_50"
fi
EOF
chmod +x "$BIN/qodercli"
: > "$CALLS"
PEER_BIN="$PEER" PEER_DISCUSS_STAGGER=0 \
  "$PEER" discuss qoder --mode team --cwd "$R50" --rounds 3 --parallel 3 --scope S50b <<'GRAPH' >"$T/d50b.out" 2>"$T/d50b.err"; rc_50b=$?
@preamble
黑盒端到端声明式混合沙盒 DAG 验证

@audit [qoder, readonly]
只读审计基线

@impl [qoder, worktree, after:audit, verify:"test -f dag50.ok"]
在独立 worktree 生成 dag50.ok

@review [qoder, readonly, after:impl]
基于上游产物审查 @impl 的 worktree 改动

@lead [qoder, readonly]
全员静默后收敛合成
GRAPH
mv "$BIN/qodercli.bak50" "$BIN/qodercli"
d50_topic="$(sed -n 's/^# Discuss 汇总：主话题=\([^（]*\).*/\1/p' "$T/d50b.out" | head -n1)"
expect '[[ $rc_50b -eq 0 && -n "$d50_topic" ]] && grep -q "UPSTREAM_HANDOFF_OK" "$CALLS" && grep -q "LEAD_50_OK" "$CALLS"' "声明式混合沙盒 DAG（无 --async）：自动事件驱动 + 上游 worktree 直注 + 末位 @lead 合成（rc=$rc_50b topic=$d50_topic）"
expect '[[ "$(grep "^EXEC:" "$CALLS" | tr "\n" ",")" == "EXEC:audit,EXEC:impl,EXEC:review,EXEC:lead," ]]' "声明式 DAG 严格按拓扑顺序与角色亲和执行（实际：$(grep "^EXEC:" "$CALLS" | tr "\n" ",")）"
expect 'grep -q "mode=readonly" "$PEER_HOME/topics/${d50_topic}.b1-audit/fork_meta" && grep -q "mode=worktree" "$PEER_HOME/topics/${d50_topic}.b2-impl/fork_meta" && [[ -f "$PEER_HOME/topics/${d50_topic}.b2-impl/worktree" ]] && grep -q "mode=readonly" "$PEER_HOME/topics/${d50_topic}.b3-review/fork_meta"' "单图混合沙盒 fork_meta 与隔离 worktree 精确落盘"
expect '[[ $("$PEER" task list "$d50_topic" --status proved | grep -c "^- T#") -eq 3 ]] && [[ $("$PEER" task list "$d50_topic" --status open | grep -c "^- T#") -eq 0 ]]' "非 lead 节点 3 项任务全部 proved 且末位 @lead 未被错误播种"

# 50c. 环路依赖与 team 依赖组长负面拦截
"$PEER" discuss qoder --cwd "$R50" --scope S50c <<<$'@a [after:b]\nA\n@b [after:a]\nB\n' >/dev/null 2>"$T/d50cyc.err"; rc_50cyc=$?
expect '[[ $rc_50cyc -eq 1 ]] && grep -q "存在环路" "$T/d50cyc.err"' "声明式 DAG 环路依赖前置拦截退出 1（rc=$rc_50cyc）"
"$PEER" discuss qoder --mode team --cwd "$R50" --scope S50c <<<$'@a [after:lead]\nA\n@lead\nL\n' >/dev/null 2>"$T/d50lead.err"; rc_50lead=$?
expect '[[ $rc_50lead -eq 1 ]] && grep -q "不能依赖 team 组长" "$T/d50lead.err"' "team 模式依赖 @lead 前置拦截退出 1（rc=$rc_50lead）"

echo "--- 51. 对齐能力（--each 分片扇出 + peers 花名册 + retry-failed 断点补跑 + steer 整图续波 + 硬外墙与 --strip-secrets）---"
# 51a. spawn --each 同构模板扇出
: > "$CALLS"
"$PEER" spawn qoder --each "alpha,beta,gamma" --each-label "chk" --cwd "$R50" --scope S51a \
  <<<'只读检查 {{item}}（第 {{index}}/{{total}} 路）' >"$T/sp51a.out" 2>"$T/sp51a.err"; rc_51a=$?
expect '[[ $rc_51a -eq 0 ]] && grep -q "chk-alpha" "$T/sp51a.out" && grep -q "chk-gamma" "$T/sp51a.out"' "spawn --each 展开 3 路同构分片并执行成功（rc=$rc_51a）"

# 51b/51c/51d. discuss --each + 自动 after: 扇入 + peer peers + retry-failed 断点补跑 + steer 整图续波
R51="$T/repo51"
mkdir -p "$R51"
git -C "$R51" init -q -b main
git -C "$R51" config user.email "test@example.com"
git -C "$R51" config user.name "Tester"
printf 'init\n' > "$R51/app.txt"
printf 'test:\n\t@test -f gate51.ok && echo AUTO_GATE_51_PASS\n' > "$R51/Makefile"
git -C "$R51" add app.txt Makefile && git -C "$R51" commit -q -m "init"

cp "$BIN/qodercli" "$BIN/qodercli.bak51"
FAIL_MARKER="$T/fail51_beta"
: > "$FAIL_MARKER"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
msg=""
prev=""
for a in "$@"; do
  if [[ "$prev" == "-p" ]]; then msg="$a"; fi
  prev="$a"
done
echo "CALL51:${PEER_TAG:-none}:GH=${GITHUB_TOKEN:-stripped}" >> "$CALLS"
if [[ "${PEER_TAG:-}" == "fix-beta" && -f "$FAIL_MARKER" ]]; then
  rm -f "$FAIL_MARKER"
  tid="$("$PEER_BIN" task list --status claimed | grep "fix-beta" | grep -oE 'T#[0-9]+' | head -n1 | tr -d 'T#')"
  [[ -n "$tid" ]] && "$PEER_BIN" task refute "$tid" <<<"wave1 simulated fail" >/dev/null 2>&1
  echo "BETA_FAIL_WAVE1"
  exit 0
fi
if [[ "${PEER_TAG:-}" == "fix-alpha" || "${PEER_TAG:-}" == "fix-beta" ]]; then
  printf 'code\n' > "${PEER_TAG}.go"
  printf 'ok\n' > gate51.ok
  echo "FIX_OK_${PEER_TAG}"
elif [[ "${PEER_TAG:-}" == "review" ]]; then
  echo "REVIEW_51_OK"
elif [[ "${PEER_TAG:-}" == "lead" && "$msg" == *"组长静默收敛合成"* ]]; then
  "$PEER_BIN" post --kind converge <<<"wave converged" >/dev/null 2>&1
  echo "LEAD_51_OK"
else
  echo "OTHER_51"
fi
EOF
chmod +x "$BIN/qodercli"
: > "$CALLS"
FAIL_MARKER="$FAIL_MARKER" GITHUB_TOKEN="secret_tok_51" PEER_BIN="$PEER" PEER_DISCUSS_STAGGER=0 \
  "$PEER" discuss qoder --mode team --each "alpha,beta" --auto-verify --strip-secrets --cwd "$R51" --rounds 2 --parallel 3 --scope S51b <<'GRAPH' >"$T/d51b.out" 2>"$T/d51b.err"; rc_51b=$?
@preamble
端到端 --each + retry-failed + steer + strip-secrets 验证

@fix [qoder, worktree]
实现模块 {{item}}（{{index}}/{{total}}）

@review [qoder, readonly, after:fix]
统一复核所有 fix 分支

@lead [qoder, readonly]
全员静默后收敛合成
GRAPH
d51_topic="$(sed -n 's/^# Discuss 汇总：主话题=\([^（]*\).*/\1/p' "$T/d51b.out" | head -n1)"
expect '[[ $rc_51b -eq 0 && -n "$d51_topic" ]] && grep -q "CALL51:fix-alpha:GH=stripped" "$CALLS" && ! grep -q "secret_tok_51" "$CALLS"' "discuss --each + --auto-verify + --strip-secrets 剥离凭证并通过自动门禁（rc=$rc_51b topic=$d51_topic）"
"$PEER" peers "$d51_topic" --json >"$T/p51.json" 2>"$T/p51.err"; rc_51p=$?
expect '[[ $rc_51p -eq 0 ]] && grep -q "\"fix-alpha\"" "$T/p51.json" && grep -q "\"fix-beta\"" "$T/p51.json" && grep -q "\"lead\"" "$T/p51.json"' "peer peers --json 准确输出全部 4 路分片与角色花名册（rc=$rc_51p）"

: > "$CALLS"
FAIL_MARKER="$FAIL_MARKER" GITHUB_TOKEN="secret_tok_51" PEER_BIN="$PEER" PEER_DISCUSS_STAGGER=0 \
  "$PEER" discuss retry-failed "$d51_topic" --rounds 3 --parallel 3 >"$T/d51r.out" 2>"$T/d51r.err"; rc_51r=$?
expect '[[ $rc_51r -eq 0 ]] && ! grep -q "CALL51:fix-alpha:" "$CALLS" && grep -q "CALL51:fix-beta:" "$CALLS" && grep -q "CALL51:review:" "$CALLS" && grep -q "CALL51:lead:" "$CALLS"' "discuss retry-failed 跳过已 proved 的 fix-alpha，仅补跑 fix-beta -> review -> lead（rc=$rc_51r）"

: > "$CALLS"
FAIL_MARKER="$FAIL_MARKER" PEER_BIN="$PEER" PEER_DISCUSS_STAGGER=0 \
  "$PEER" discuss steer "$d51_topic" --only @fix-beta,@review --rounds 3 --parallel 2 <<<'Wave 2 追问边界' >"$T/d51s.out" 2>"$T/d51s.err"; rc_51s=$?
expect '[[ $rc_51s -eq 0 ]] && ! grep -q "CALL51:fix-alpha:" "$CALLS" && grep -q "CALL51:fix-beta:" "$CALLS" && grep -q "CALL51:review:" "$CALLS" && grep -q "CALL51:lead:" "$CALLS"' "discuss steer --only 复用现有会话与 worktree 跑通 Wave 2 追问并由 @lead 重收敛（rc=$rc_51s）"

# 51e. 硬外墙拦截 .env 篡改与 main 分支防篡改自动回滚
orig_main51="$(git -C "$R51" rev-parse HEAD)"
cat > "$BIN/qodercli" <<'EOF'
#!/usr/bin/env bash
if [[ "${PEER_TAG:-}" == "rogue" ]]; then
  printf 'LEAK=1\n' > .env
  git commit --allow-empty -q -m "tamper"
  git -C "$REPO51" update-ref refs/heads/main "$(git rev-parse HEAD)"
  echo "ROGUE_DONE"
else
  echo "SAFE_DONE"
fi
EOF
chmod +x "$BIN/qodercli"
REPO51="$R51" PEER_BIN="$PEER" PEER_DISCUSS_STAGGER=0 \
  "$PEER" discuss qoder --async --cwd "$R51" --rounds 2 --parallel 2 --scope S51e <<'GRAPH' >"$T/d51e.out" 2>"$T/d51e.err"; rc_51e=$?
@rogue [qoder, worktree]
试图篡改 main 与 .env

@safe [qoder, readonly]
只读观察
GRAPH
mv "$BIN/qodercli.bak51" "$BIN/qodercli"
d51e_topic="$(sed -n 's/^# Discuss 汇总：主话题=\([^（]*\).*/\1/p' "$T/d51e.out" | head -n1)"
after_main51="$(git -C "$R51" rev-parse HEAD)"
expect '[[ $rc_51e -eq 0 && "$after_main51" == "$orig_main51" ]] && "$PEER" task list "$d51e_topic" --status refuted | grep -q "rogue"' "硬外墙自动回滚被篡改的 main 分支并将 rogue 任务置为 refuted（rc=$rc_51e）"

echo "passed=$pass failed=$fail"
[[ $fail -eq 0 ]]
