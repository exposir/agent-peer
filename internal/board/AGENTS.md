module: internal/board/
level: L2
parent: ../AGENTS.md
members:
  handle.go: SQLite WAL 连接句柄、忙等待指数退避事务封装、Schema 建表与存量数据自动导入
  mirror.go: 确定性 JSON 序列化器与 board.jsonl、tasks.json 文件锁保护实时镜像同步器
  posts.go: 黑板消息追加（AppendPost）、多维过滤读取（Read）与收敛统计查询（GetStats）
  tasks.go: 任务池写入状态机，支撑 DAG 前置依赖拓扑校验、原子抢单与验证命令 TOCTOU 门禁
  tasks_query.go: 父任务拆解（TaskSplit）及任务列表/详情（TaskList/TaskShow）文本与 JSON 投影器
  types.go: 黑板帖子、DAG 任务、统计快照数据结构及冲突/验证失败哨兵错误定义
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
