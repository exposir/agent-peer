module: dashboard/web/src/components/
level: L2
parent: ../AGENTS.md
submodules:
  ui/: Nova 风格基础按钮、徽章、分段器、空状态与模态框设计原语
members:
  BoardView.tsx: 五列可拖拽看板主视图，支持列排序、置顶折叠、needs_you 注意力归列、长列虚拟窗口与异常锁一键清理
  CanvasDagOverlays.tsx: 画布拓扑渲染原子集（阶段头与沙盒域框背景、SVG 贝塞尔/互评弧/生命线边层与标签、黑板任务池节点卡、模式与可选轮次序号芯片）
  CanvasSwimlaneLayer.tsx: 多轮生命线时序泳道世界层渲染器（可见泳道数与已藏分支标题栏、带 model tooltip 与 agent · model 副标签的 Root/分支角色泳道行、真实时间列 R1/R2 轮次块、角色标签与生命线/因果连边）
  CanvasToolbar.tsx: 画布顶部浮动工具栏（运行/最近编排切换、空间拓扑与时序泳道双视图开关、隐藏已完成开关与实时遥测徽章）
  CanvasView.tsx: 无限编排画布容器，驱动平移缩放、视口裁剪、惰性指针捕获拖拽、空间拓扑/时序泳道双视图切换、隐藏已完成开关与切换重算 Fit、模式切换与运行/待合入状态文案区分
  CanvasWorld.tsx: 无限画布空间拓扑世界层渲染器（编排簇框、可见节点与已藏分支标题栏、阶段头与沙盒域框、SVG 边层与任务节点卡、带 agent · model 标签的节点卡片与 SHARED BOARD 三态徽标）、缩略小地图与缩放 HUD
  Dashboard.tsx: 顶层工作台布局容器，连接增量 SSE、深链同步、AI 摘要预取、随概览剪枝缺失话题路由历史、快捷键与双栏伸缩面板
  FlowSubcomponents.tsx: 编排流原子展示组件集（拓扑节点卡按 effectiveStatus 展示家族状态、四阶段步进条、任务树行与黑板帖子卡片）
  FlowTimelineBoard.tsx: 编排流下半区同步并发泳道甘特图与共享黑板任务树/回复线程双栏面板
  FlowView.tsx: 编排全链路可视化主面板，整合汇总指标头、收敛三态与根节点家族聚合状态、阶段步进条、SVG 有向拓扑图与时序黑板区
  GcDialog.tsx: 垃圾回收干跑预览与确认执行模态弹窗
  Inspector.tsx: 详情抽屉核心容器，承载可拖拽排序标签栏、层级滚动记忆、随黑板与 worktree 状态刷新的静默详情刷新、交互控制面与运维确认流，顶栏与元信息委托 InspectorHeader
  InspectorComposer.tsx: 详情抽屉底部交互控制面，提供 ⌘Enter 续聊派发、超时一键续跑、未合入分支一键合入、branch-only 禁用误合入提示与分支丢弃
  InspectorDock.tsx: 飞书式单抽屉无极钻取路由外壳，提供悬浮前后步进器与历史栈悬停预览浮层
  InspectorHeader.tsx: 详情抽屉顶栏独立视图，承载面包屑、标题摘要、状态徽章、摘要/置顶/停轮/清锁动作、含 model 元信息的网格与用量条
  InspectorLiveTab.tsx: Live 实时观测标签页，优先追踪 running.latestLogFile，展示主 Agent 全局实时进展、单节点最新进展与 250 行渐进日志流
  InspectorTabs.tsx: 可拖拽标签头按钮及 Transcript 轮次折叠面板、Plan 计划表、Branches 血缘面板与黑板摘要子区块
  LiveEventRow.tsx: Live 日志流单条事件行，承载类别图标、长事件折叠开关与序号展示
  ToastViewport.tsx: 右下角带动画的全局操作反馈轻提示视口
  TopBar.tsx: 双层紧凑顶栏，集成品牌连接态、三视图切换、搜索与作用域过滤条及实时资源与 default_agent 模型路由遥测徽章
  TopicCard.tsx: 精细 memo 化的看板话题卡片，展示语义标题摘要、agent · model 芯片、主从计数、needs_you 徽标、实时尾事件与子分支折叠盒
  TreeView.tsx: 支持视口虚拟化的多级父子话题树视图
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
