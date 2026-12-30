module: internal/proc/
level: L2
parent: ../AGENTS.md
members:
  offline.go: 子进程环境变量构造器（BuildChildEnv/VerifyEnv）、宿主进度看板桩与 --offline 断网桩注入器
  quota.go: ANSI 转义清洗与基于 64KB 有界尾读的 429/配额耗尽卡死探测器
  reaper.go: 进程组超时监管执行器（含软超时重检续期）与基于 PEER_ROUND 令牌的孤儿进程树回收器
  shell.go: 委托 pkg/peercore/procgroup 实现 Setpgid 进程组隔离的 bash 验证命令执行器（RunShell）
  tail.go: O(1) 有界日志尾读（ReadTail/TailReadBytes）与截断行边界裁剪器（DropPartialFirstLine）
  types.go: 子进程监管配置（ExecOpts）与退出状态回执（ExecResult）类型定义
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
