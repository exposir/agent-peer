module: internal/board/
level: L2
parent: ../AGENTS.md
members:
  handle.go: SQLite WAL 连接句柄、openBoardReadOnly 只读连接（immutable/mode=ro）、user_version 只读快路径 Schema 迁移、board.jsonl 条件导入、CheckpointWAL 与单调 RFC3339Nano updated_at 生成器
  mirror.go: 确定性 JSON 序列化器与 board.jsonl、tasks.json 文件锁保护实时镜像同步器
  posts.go: 黑板消息追加（AppendPost）、只读多维过滤读取（Read，无 board.db 时内存解析 board.jsonl）、未读定向回复检索（ReadUnreadReplies）与收敛统计查询（GetStats）
  tasks.go: 任务池写入状态机，支撑 assignee 角色亲和原子抢单、零写锁只读探测的上游证伪传播中止（FailUnsatisfiableTasks）与进程组隔离的验证命令 TOCTOU 门禁
  tasks_dag.go: 任务 DAG 依赖字符串解析、递归 split 子树就绪判定（taskDepsReady）、只读列探测与 assignee 亲和匹配辅助
  tasks_query.go: 父任务拆解（TaskSplit）及只读不建库的任务列表/详情（TaskList/TaskShow）文本与 JSON 投影器
  types.go: 黑板帖子、DAG 任务、统计快照数据结构及冲突/验证失败哨兵错误定义
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
