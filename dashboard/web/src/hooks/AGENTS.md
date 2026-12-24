module: dashboard/web/src/hooks/
level: L2
parent: ../AGENTS.md
members:
  use-latest-events.ts: 活跃话题尾事件零 HTTP 内联提取钩子（仅在内联字段缺省时回退单次拉取）
  use-log-stream.ts: 单话题原始日志 SSE 流（snapshot/append/reset）生命周期订阅钩子
  use-orchestration.ts: 按根话题与家族变更签名异步拉取编排全链路负载钩子
  use-overview-stream.ts: 订阅 /api/events?mode=patch 增量概览 SSE 流并原地应用差量补丁的实时数据泵
  use-topic-close-actions.ts: 清理死锁与停止运行中轮次的二次确认状态与异步提交钩子
  use-topic-detail.ts: 带 AbortController 竞态取消保护的单话题详情异步加载钩子
  use-virtual-window.ts: 零外部依赖的 O(1) 视口虚拟滚动切片计算钩子
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
