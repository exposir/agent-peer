// [INPUT]: 仅依赖标准库 errors
// [OUTPUT]: 定义 ErrConflict/ErrVerifyFailed 哨兵错误及 Post、Task、SplitItem、ReadOpts、ReadResult、Stats 结构
// [POS]: internal/board 的黑板与任务池领域模型层，不含 SQL 连接细节
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package board

import "errors"

// ErrConflict signals exit code 10 (task already claimed or TOCTOU stale status).
var ErrConflict = errors.New("board conflict")

// ErrVerifyFailed signals exit code 2 (task verify_cmd failed).
var ErrVerifyFailed = errors.New("task verify failed")

type Post struct {
	Seq     int    `json:"seq"`
	Time    string `json:"time"`
	Author  string `json:"from"`
	Topic   string `json:"topic"`
	Kind    string `json:"kind"`
	ReplyTo *int   `json:"reply_to,omitempty"`
	TaskID  *int   `json:"task_id,omitempty"`
	Text    string `json:"text,omitempty"`
	Body    string `json:"body"`
}

type Task struct {
	ID        int    `json:"id"`
	ParentID  *int   `json:"parent_id"`
	DependsOn []int  `json:"depends_on,omitempty"`
	Title     string `json:"title"`
	Body      string `json:"body"`
	Status    string `json:"status"`
	Owner     string `json:"owner"`
	Assignee  string `json:"assignee,omitempty"`
	Result    string `json:"result"`
	VerifyCmd string `json:"verify_cmd"`
	VerifyCWD string `json:"verify_cwd"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

type ReadOpts struct {
	Seq          int
	Since        int
	Tail         int
	Kind         string
	TaskID       int
	ReplyTo      int
	Author       string
	Compact      bool
	PreviewChars int
	MaxChars     int
}

type ReadResult struct {
	Topic   string `json:"topic"`
	Head    int    `json:"head"`
	Entries []Post `json:"entries"`
}

type Stats struct {
	Topic       string         `json:"topic"`
	Head        int            `json:"head"`
	Posts       int            `json:"posts"`
	Kinds       map[string]int `json:"kinds"`
	Tasks       map[string]int `json:"tasks"`
	Converged   bool           `json:"converged"`
	ConvergeSeq *int           `json:"converge_seq"`
}

type SplitItem struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}
