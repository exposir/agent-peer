module: pkg/peercore/
level: L2
parent: ../AGENTS.md
submodules:
  orchestrator/: 事件驱动 DAG 解锁、信箱热唤醒、静默收敛与防风暴唤醒策略内核
  procgroup/: Setpgid 进程组隔离、超时整组 SIGKILL 与 WaitDelay 命令执行器
  ratelimit/: 错峰冷启动、AIMD 自适应并发与 429 指数退避冷却状态机
  safety/: 主分支零子进程快照回滚、受保护路径核验、外发凭证剥离与零配置默认门禁探测器
  worktree/: 零子进程 .git 元数据解析与五态工作树物理探测真源
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
