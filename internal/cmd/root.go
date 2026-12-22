package cmd

import (
	"fmt"
	"os"
)

// Run is the top-level CLI entrypoint (implemented across internal/cmd/*.go).
func Run(args []string) int {
	fmt.Fprintln(os.Stderr, "peer: bootstrap skeleton")
	return 1
}
