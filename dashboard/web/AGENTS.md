module: dashboard/web/
level: L2
parent: ../AGENTS.md
submodules:
  src/: 前端组件、Hooks、领域纯函数、Zustand 状态库与模块化样式表源码树
members:
  index.html: 带严格本地 CSP 策略的 React 挂载宿主页面模板
  package.json: 前端依赖清单（React 19 / Zustand 5 / Motion 12 / dnd-kit / Lucide）与构建测试脚本
  tsconfig.json: 严格模式 TypeScript 编译与 JSX 类型检查配置
  vite.config.ts: Vite 生产分包构建（输出至 ../public）与 Vitest JSDOM 单测运行配置
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
