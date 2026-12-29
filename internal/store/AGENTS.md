module: internal/store/
level: L2
parent: ../AGENTS.md
members:
  config.go: 全局配置加载器、七类 Agent 优先级顺序真源（含 default_agent 覆盖）、别名归一化与根话题链追溯
  host.go: 父进程链 PPID 回溯宿主 Agent（claude/codex/qoder/agy）与会话标识自动识别器
  lock.go: 基于原子 mkdir 的话题锁、全局资源互斥锁、并发槽位排队与 LIFO 退出释放器
  topic.go: AtomicWriteFile 原子落盘与失败清残、单话题 state.json 原子读写、meta/transcript 持久化、.log/.log.gz 轮次计数与子分支注册表操作接口
  usage.go: 单轮 usage.jsonl 追加写入与多轮 Token/缓存/美元成本累计汇总器
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
