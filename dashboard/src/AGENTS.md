module: dashboard/src/
level: L2
parent: ../AGENTS.md
members:
  board-reader.mjs: SQLite board.db 只读直连读取器（含 DAG depends_on 解析、converged/convergeState 三态、任务摘要与互评边镜像聚合及 JSONL/JSON 自动降级）
  formatters.mjs: 前后端同构的时间戳、持续时长、相对时间与字节数格式化真源
  log-parser.mjs: 七类 Agent 原始日志流增量解析状态机（含 agy stream-json 与 agy-cli/antigravity/claude-code 别名），统一输出结构化 RawEvent 序列
  ops-control.mjs: 交互控制面动作执行器，支持按话题 scope 受并发约束派发续聊/续跑轮次（ask）并回推异步失败（merge/drop），拦截 Ensemble 托管话题
  ops.mjs: 受控运维动作执行器，校验锁与进程指纹后执行清死锁、停轮次、杀子进程与 GC，批量清锁排除 Ensemble 托管话题
  orchestration-flow.mjs: 编排全链路合成引擎，组装多级分支拓扑边、并发泳道、四阶段状态、黑板证据、convergeState 三态与节点家族 effectiveStatus 聚合及快照缓存
  orchestration-node.mjs: 编排家族成员内存快速发现与单节点多轮次时间跨度、用量及慢分支采集器（兼容 .log.gz 去压缩后缀旁路文件）
  overview-snapshot.mjs: 含 bootId 纪元的冷启动磁盘索引 v12 缓存（关键文件、fork_meta 指纹与 topic.model/roundTimes 语义校验）、Ensemble 托管话题与作用域全链路排除、存量话题增量指纹巡检与未合入/worktree 话题探针失效重采、惰性 Buffer 快照构建器与增量 SSE Patch 环形缓冲区
  peer-store.mjs: PeerStore 核心门面（实例级 bootId、worktree 物理探针、强制核验与快照超时保护）与 fs.watch 递归监听自愈重建总线，聚合各子模块方法簇并重导出公共契约
  proc-inspector.mjs: 基于 kill(pid,0) 与 lstart 缓存的零子进程存活探针及共享 ps 进程表采样器
  raw-tail.mjs: 活跃话题增量尾事件快速读取器（_readLatestEventFast）与原始日志区间随机读取接口
  server.mjs: 本地回环 Host/Origin 校验 HTTP API 网关，全量 POST CSRF 防护并分发概览/详情/编排/日志/AI 摘要与交互控制面，运维 POST 后使探针缓存失效并触发强制对账
  sse-static.mjs: 严格 CSP 安全响应头、bootId Last-Event-ID 续传（同 revision 跳过全量重发）的概览 SSE 推流、ops-error 广播、单话题日志 SSE 推流、异常连接清理与防穿越静态文件服务
  store-parsers.mjs: 话题/日志命名校验（含 .log.gz）、PeerStoreError、Ensemble 托管话题与作用域唯一真源判定谓词、gzip 后缀剥离助手及 KV/State/Usage/Transcript/Plan/Timestamp 纯函数解析器
  topic-collector.mjs: 作用域与资源锁扫描器及单话题状态分类器（排除 Ensemble 托管话题与作用域，精确区分死锁、卡住、超时、限流、中断、失败与 worktree 物理探针状态，按 state.updated_at 等语义源计算 updatedAt，解析 fork_meta 输出 inheritFrom/readonly/sandboxMode 并在 meta.created 缺失时回落 fork_meta.created，兼容 .log.gz 压缩轮次并导出每轮 mtimeMs 精简数组 roundTimes，按 usage.jsonl > state.usage.model > 首 4KB 日志 init.model > 活跃态 config 回退解析 topic.model）
  topic-summarizer.mjs: 本地规则零延迟兜底摘要提取器与后台指纹缓存驱动的 Magpie AI 标题摘要生成器（摘要队列排除 Ensemble 托管话题，agy 与 Antigravity 直连模型回退到 Magpie 可用模型）
  worktree-prober.mjs: worktree 物理状态 TTL 探针，零子进程纯文件读取 .git 目录/文件、commondir、松散 refs/heads 与 packed-refs 并区分 pending/branch-only/orphaned/unknown
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
