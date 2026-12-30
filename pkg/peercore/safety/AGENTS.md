module: pkg/peercore/safety/
level: L2
parent: ../AGENTS.md
members:
  guard.go: 主分支零子进程快照回滚（SnapshotProtectedRefs/VerifyAndRestoreProtectedRefs）、受保护路径校验（CheckChangedFiles）与外发凭证剥离（StripEnv）
  verify.go: 零配置仓库默认门禁探测器（DetectDefaultVerifyCmd）、Git 改动采集（ListChangedFiles）与轮次硬外墙验收执行器（EvaluateTurn）
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
