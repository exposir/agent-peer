module: internal/
level: L2
parent: ../AGENTS.md
submodules:
  adapter/: 七类外部 AI Agent CLI（claude/codex/qoder/dst/opencode/pi/agy）协议适配与软超时策略层
  board/: SQLite WAL 共享黑板与 DAG 任务池引擎（含 JSONL/JSON 双镜像投影）
  cmd/: 全部 CLI 子命令参数解析、单轮执行内核与多路并发编排控制器
  gitwt/: Git Worktree 隔离分支创建、三方合并、着陆与回收生命周期层
  proc/: 子进程组 PGID 信号监管、防孤儿回收、离线网络隔离与配额限流探测层
  store/: 磁盘话题目录契约、跨进程原子文件锁、宿主会话识别与 Token 用量累加层
members:
  (none)
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
