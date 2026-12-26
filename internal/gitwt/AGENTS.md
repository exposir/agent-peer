module: internal/gitwt/
level: L2
parent: ../AGENTS.md
members:
  gitwt.go: 隔离 Git Worktree 创建、脏工作区检查、三方合并、仓级原子合并锁串行着陆与 worktree prune 安全回收实现
  reconcile.go: 委托 pkg/peercore/worktree 零子进程五态探针并原子写入 cleaned/landed_sha 标记
  types.go: WorktreeInfo 工作树元数据字段定义（含 LandedSHA）
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
