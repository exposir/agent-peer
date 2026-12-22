package cmd

func (a *App) cmdStatus(args []string) int {
	a.errf("peer: status not implemented")
	return 1
}

func (a *App) cmdRunning(args []string) int {
	a.errf("peer: running not implemented")
	return 1
}

func (a *App) cmdGC(args []string) int {
	a.errf("peer: gc not implemented")
	return 1
}
