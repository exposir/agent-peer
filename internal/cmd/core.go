package cmd

func (a *App) runAsk(opts AskOpts) int {
	a.errf("peer: ask not implemented")
	return 1
}

func (a *App) cmdAsk(args []string) int {
	a.errf("peer: ask not implemented")
	return 1
}

func (a *App) cmdSayOrNew(mode string, args []string) int {
	a.errf("peer: %s not implemented", mode)
	return 1
}

func (a *App) cmdAdopt(args []string) int {
	a.errf("peer: adopt not implemented")
	return 1
}

func (a *App) cmdCurrent(args []string) int {
	a.errf("peer: current not implemented")
	return 1
}

func (a *App) cmdAttach(args []string) int {
	a.errf("peer: attach not implemented")
	return 1
}

func (a *App) cmdList() int {
	a.errf("peer: list not implemented")
	return 1
}

func (a *App) cmdShow(args []string) int {
	a.errf("peer: show not implemented")
	return 1
}
