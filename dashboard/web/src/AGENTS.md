module: dashboard/web/src/
level: L2
parent: ../AGENTS.md
submodules:
  components/: 工作台壳层、三主视图（Board/Tree/Canvas）、飞书式无极抽屉与编排可视化组件集
  hooks/: 增量概览 SSE、实时日志流、视口虚拟化与话题详情/编排异步取数钩子集
  lib/: 看板分列、家族层级聚合、画布空间拓扑与时序泳道排版、实时进展提炼与深链编解码纯函数库
  store/: Zustand 全局客户端持久化 UI 状态与浮动通知队列
  styles/: 按领域拆分的 11 个 Nova 令牌与视图样式模块
  types/: Electron 预加载全局窗口桥接类型补充声明
members:
  index.css: 按确定级联顺序聚合引入 ./styles/ 基础模块样式表，与 main.tsx 追加引入的 canvas-dag.css 共同构成全局样式入口
  main.tsx: React 19 根节点挂载、顶层错误边界与 Electron 托盘 IPC 事件绑定入口
  types.ts: 前后端共享的含 bootId 重启纪元、worktreeState 物理探针、roundTimes 每轮 mtimeMs、inheritFrom/readonly/sandboxMode、boardSummary convergeState/tasks/peerLinks 与 CanvasVisualMode 的概览、增量补丁、话题详情、日志事件、黑板任务与编排负载类型真源
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
