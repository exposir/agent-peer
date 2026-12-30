module: internal/cmd/
level: L2
parent: ../AGENTS.md
members:
  board_post_read.go: peer post 与 peer read 命令实现及根话题黑板自动定位辅助
  board_task.go: peer task 子命令族控制器（add/claim/done/prove/refute/reopen/split/list/show）
  branch_common.go: 分支子命令共享辅助、主锚点自动创建（brEnsureForkRoot）与 fork/merge 提示词组装
  branch_fork_drop.go: peer fork（3 层深度上限、父级原子编号锁防并发撞号、含 RFC3339 created 的原子 fork_meta 持久化、只读免同仓告警与隔离 worktree 派生）与 peer drop 分支清理实现
  branch_merge_wait.go: peer merge（自底向上多级合并、--land 着陆预检、幂等 merged 落盘与孤立 worktree 提示）与 peer wait 阻塞汇合实现
  common.go: 跨子命令统一的命名正则校验、宿主默认作用域推断、文件探测与键值首项读取底座
  core_cmds.go: ask、say、new、adopt、list、show、current、attach 单话题会话命令参数解析器
  core_run.go: runAsk 单轮会话执行内核、模型标识 slug 推断器、有界诊断尾输出器与资源互斥锁排队获取器
  discuss.go: peer discuss 多角色黑板协作入口、--each 分片接入、工作树初始化、硬外墙快照、discuss_manifest 落盘与轮次提示词模板
  discuss_async.go: peer discuss 同步栅栏轮次引擎（runSync）、基于 pkg/peercore/orchestrator 的事件驱动异步编排引擎（runAsync，含硬外墙与自动门禁验收、DAG 解锁、reply_to 热唤醒、AIMD 429 退避与 swarm/team 收敛）与汇总收尾器
  discuss_graph.go: peer discuss 声明式 DAG 节点属性解析、环路与组长校验、稳定 Kahn 拓扑排序、多波次 assignee 亲和播种与上游依赖产物投影器
  discuss_ops.go: discuss_manifest.json 持久化读写、peer peers 队内实时花名册、discuss retry-failed 失败分片断点补跑与 discuss steer 整图续波追问
  multi_common.go: 多路并发编排共享底座，提供 multiRunAsk 测试接缝、PEER_VERIFY_TIMEOUT 进程组 shell 执行器、错峰启动、Worker 克隆与信号清理上下文
  ops_common.go: 纯 Go Git 主仓根解析器（opsGitMainTop）、锁存活探测、子进程树采样与 .log/.log.gz 轮次计数及日志尾部摘要提取
  ops_gc_compress.go: peer gc --compress-days 空闲话题日志原子 gzip 压缩（保留 mtime、双份残留自愈）与持话题锁的 board.db WAL TRUNCATE 回收执行器
  ops_running_gc.go: peer running 活跃进程树快照（64KB 有界尾读）、单话题僵死锁只读干跑与 guard 锁摘除、peer gc 零副作用 --yes 回收与孤立 worktree 标记核销实现
  ops_status.go: peer status 单作用域状态与 16 协程并发项目级全话题状态/用量聚合视图
  root.go: App 运行时依赖容器、顶层命令路由表（Dispatch）、用法横幅与作用域当前话题指针读写接口
  shards.go: 同构分片模板 {{item}} 展开器（mvExpandShards/mvExpandSpawnEach/mvExpandDiscussEach）及下游 after: 自动扇入改写器
  spawn.go: peer spawn 多分段输入与 --each 模板扇出解析、跨 Agent 模型名自适应映射与并行探路调度器（worker Wait=true 排队）
  verify.go: peer verify 独立交叉验证命令，执行测试脚本、采集 Git 变更并驱动评审话题输出裁决
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
