module: scripts/
level: L2
parent: ../AGENTS.md
members:
  build.sh: Go 单二进制 peer-bin 原子编译与 macOS 代码签名交付脚本
  peer-shim.sh: 解析真实路径、按需触发首次自举编译并 exec 委托 peer-bin 的 CLI 入口垫片
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
