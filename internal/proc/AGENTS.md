module: internal/proc/
level: L2
parent: ../AGENTS.md
members:
  offline.go: 子进程环境变量构造器（BuildChildEnv/VerifyEnv）与 --offline 断网桩命令注入器
  quota.go: ANSI 转义清洗与实时日志流 429/配额耗尽静默卡死探测器
  reaper.go: 进程组超时监管执行器（含软超时重检续期）与基于 PEER_ROUND 令牌的孤儿进程树回收器
  types.go: 子进程监管配置（ExecOpts）与退出状态回执（ExecResult）类型定义
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
