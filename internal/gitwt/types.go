package gitwt

// WorktreeInfo holds parsed $bdir/worktree metadata.
type WorktreeInfo struct {
	Path    string
	Branch  string
	Repo    string
	BaseRef string
	BaseSHA string
	Cleaned string
}
