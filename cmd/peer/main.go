// [INPUT]: 依赖标准库 os 与 internal/cmd.Run 命令入口
// [OUTPUT]: 提供 peer-bin 单一静态二进制进程主入口并将退出码原样交还操作系统
// [POS]: cmd/peer 的唯一进程启动器，不包含任何业务逻辑
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package main

import (
	"os"

	"github.com/exposir/agent-peer/internal/cmd"
)

func main() {
	os.Exit(cmd.Run(os.Args[1:]))
}
