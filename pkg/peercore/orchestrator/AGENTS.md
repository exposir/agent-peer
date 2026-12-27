module: pkg/peercore/orchestrator/
level: L2
parent: ../AGENTS.md
members:
  engine.go: 事件驱动多智能体调度引擎（Engine），串联 DAG 自动解锁、信箱热唤醒、快照门控的证伪传播、AIMD 429 退避定时器收口与静默收敛
  policy.go: 跨产品同构的编排模式解析、防风暴信件过滤与组长紧急中断裁决函数
  types.go: 编排引擎领域数据结构、事件结构与宿主 Backend 适配器接口契约
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
