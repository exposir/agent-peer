module: dashboard/web/src/lib/
level: L2
parent: ../AGENTS.md
members:
  api.ts: 统一封装全部后端查询与全量 POST CSRF 加头请求客户端
  board-dnd.ts: 看板卡片置顶、重排与跨只读状态列拖拽落点裁决纯函数
  board.ts: 五列看板定义（含 needs_you 注意力归列）、家族状态上浮分列投影（CST 感知时间排序）与三档展示范围（含子Peer/主任务/全部）过滤器
  canvas-dag-model.ts: 画布 DAG 语义模型纯函数（沙盒模式与芯片解析、任务状态色调、任务依赖拓扑 rank、owner 归属解析与多阶段波次/继承链阶段计算）
  canvas-dag.ts: 空间 DAG 簇布局器（多阶段波次列、阶段头与流向边、沙盒域框、任务池 DAG 节点与依赖/归属边、继承边与互评弧线）
  canvas-geometry.ts: 无限画布几何网格/任务/阶段/泳道常量、宿主会话簇合成器、CST 感知时间排序、运行与待合入状态判定与贝塞尔/互评弧曲线/自适应视口算法
  canvas-layout.ts: 无限画布多簇网格自动排版引擎（按 visualMode 分派空间 DAG 与时序泳道簇布局，统一承载 1..N 主从家族与宿主协调器拓扑，active 模式保持运行中单节点可见，recent 模式按语义更新时间截取）
  canvas-swimlane.ts: 时序泳道簇布局器（按 Root 与分支角色分行、阶段列横排时间轴节点并投影跨泳道派生/继承/互评连线）
  canvas-viewport.ts: 画布视口缩放/拖拽会话模型与缩略小地图投影纯函数
  deep-link.ts: 无极钻取路由栈（?topic=&stack=）与浏览器地址栏双向编解码纯函数
  dnd-collision.ts: 隔离列容器与卡片容器的 dnd-kit 复合碰撞检测策略
  filters.ts: 搜索词、Agent、仓库、needs_you/异常态多维过滤匹配器及下拉选项提取函数
  flow-topology.ts: 编排流有向拓扑图节点/连线坐标计算器、时间轴窗口推导与帖子作者归属解析器
  format.ts: 前端状态文案、语义色调（区分超时/限流/中断/错误）、CST +08:00 感知时间解析/格式化、日志事件分类与文本中间截断工具
  hierarchy.ts: 多级主从家族树构建器，计算全祖先路径、有效状态上浮、CST 感知时间排序、累计 Token 成本与并发子进程数
  host-scope.ts: 从作用域映射与 worktree 路径识别宿主主会话（Claude/Codex/AGY/Ensemble）归属
  inspector-fold.ts: Transcript 轮次默认折叠窗口与长工具日志折叠阈值度量纯函数
  inspector.ts: 详情抽屉五标签顺序规范化与基于话题运行态势的默认激活标签推导器
  live-progress.ts: 主 Agent 全局实时进展与单节点最新进展态势浓缩纯函数（CST 感知时间解析）
  log-state.ts: 基于 O(1) Set 去重与 1200 条滑窗上限的流式日志有界状态机
  orchestration.ts: 编排模式文案、慢分支判定、甘特条百分比几何、CST 感知时间排序、DAG 任务树与黑板回复线程构建器
  tree.ts: 复用 hierarchy 真源构建保留命中子孙祖先链的 TreeView 递归树节点
  utils.ts: Tailwind 类名合并（cn）与异常消息安全提取（errorMessage）底层工具
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
