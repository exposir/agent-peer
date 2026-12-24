module: cmd/peer/
level: L2
parent: ../AGENTS.md
members:
  main.go: 二进制唯一启动入口，将 os.Args 转发至 internal/cmd.Run 并回传退出码
[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
