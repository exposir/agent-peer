module: dashboard/electron/
level: L2
parent: ../AGENTS.md
members:
  main.mjs: Electron 主进程入口，统筹内嵌 HTTP 服务、主窗口崩溃退避自愈、休眠唤醒与前台节流重同步、needs_you/deadlock 原生通知、托盘联动、单实例锁与优雅退出
  path-env.mjs: macOS GUI 进程 PATH 补全器，确保主进程可调用 Homebrew、系统工具与 ~/.local/bin
  preload.cjs: ContextBridge 安全预加载脚本，向渲染层暴露托盘选话题与刷新概览只读订阅接口
  smoke-check.mjs: 桌面端内置全交互冒烟自检引擎，自动核验挂载、点击、折叠、清锁、视图切换与截图
  status-summary.mjs: 活跃/异常话题计数、needs_you/deadlock 提醒去重键汇总器与 macOS 菜单栏托盘模板生成纯函数
  window-state.mjs: 桌面窗口尺寸与屏幕坐标归一化校验及原子文件持久化模块
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
