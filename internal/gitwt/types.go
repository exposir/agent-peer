// [INPUT]: 无外部依赖
// [OUTPUT]: 定义 WorktreeInfo 结构（Path、Branch、Repo、BaseRef、BaseSHA、Cleaned、LandedSHA）
// [POS]: internal/gitwt 的隔离工作树元数据模型，对应话题目录下 worktree 键值文件
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package gitwt

// WorktreeInfo holds parsed $bdir/worktree metadata.
type WorktreeInfo struct {
	Path      string
	Branch    string
	Repo      string
	BaseRef   string
	BaseSHA   string
	Cleaned   string
	LandedSHA string
}
