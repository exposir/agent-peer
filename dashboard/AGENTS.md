module: dashboard/
level: L2
parent: ../AGENTS.md
submodules:
  bin/: 看板独立 HTTP 服务命令行启动入口
  electron/: macOS Electron 桌面主进程、托盘菜单、窗口状态与自动化冒烟探针
  scripts/: 桌面应用图标离线光栅化生成与 /Applications 原子安装脚本
  src/: Node.js 实时状态存储、增量 SSE 推流、SQLite 黑板读取、AI 摘要与受控运维后端
  web/: React 19 + TypeScript + Zustand + Vite 实时编排监控前端工程
members:
  package.json: Dashboard 桌面与服务端包清单、统一测试入口（npm test）及 electron-builder 打包配置
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
