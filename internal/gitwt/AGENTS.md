module: internal/gitwt/
level: L2
parent: ../AGENTS.md
members:
  gitwt.go: 隔离 Git Worktree 创建、脏工作区检查、三方合并、仓级原子合并锁串行着陆与 worktree prune 安全回收实现
  reconcile.go: worktree 元数据与 Git 目录/分支物理状态五态探针及 cleaned/landed_sha 原子标记写入
  types.go: WorktreeInfo 工作树元数据字段定义（含 LandedSHA）
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
