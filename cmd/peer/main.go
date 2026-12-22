package main

import (
	"os"

	"github.com/exposir/agent-peer/internal/cmd"
)

func main() {
	os.Exit(cmd.Run(os.Args[1:]))
}
