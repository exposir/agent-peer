// [INPUT]: 依赖标准库 context、database/sql、fmt、sort、strconv、strings
// [OUTPUT]: 提供 parseDependsOn、formatDependsOn、formatDepRefs、taskQuerier 与递归 split 子树 DAG 依赖就绪判定器（taskDepsReady）
// [POS]: internal/board 的 DAG 依赖解析与就绪判定辅助层，供 tasks.go 与 tasks_query.go 调用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package board

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

func parseDependsOn(raw string) []int {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	seen := map[int]bool{}
	var out []int
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		part = strings.TrimPrefix(part, "T#")
		part = strings.TrimPrefix(part, "#")
		if part == "" {
			continue
		}
		n, err := strconv.Atoi(part)
		if err != nil || n <= 0 || seen[n] {
			continue
		}
		seen[n] = true
		out = append(out, n)
	}
	sort.Ints(out)
	return out
}

func formatDependsOn(ids []int) string {
	if len(ids) == 0 {
		return ""
	}
	seen := map[int]bool{}
	clean := make([]int, 0, len(ids))
	for _, n := range ids {
		if n > 0 && !seen[n] {
			seen[n] = true
			clean = append(clean, n)
		}
	}
	sort.Ints(clean)
	parts := make([]string, len(clean))
	for i, n := range clean {
		parts[i] = strconv.Itoa(n)
	}
	return strings.Join(parts, ",")
}

func formatDepRefs(ids []int) string {
	if len(ids) == 0 {
		return ""
	}
	parts := make([]string, len(ids))
	for i, n := range ids {
		parts[i] = fmt.Sprintf("#%d", n)
	}
	return strings.Join(parts, ",")
}

type taskQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type depState int

const (
	depPending depState = iota
	depProved
	depRefuted
)

// depVerdict resolves one dependency task recursively. A split task is ready
// only when it has children and every child is proved; any refuted descendant
// classifies it refuted; otherwise it stays pending.
func depVerdict(ctx context.Context, q taskQuerier, id int, seen map[int]bool) (depState, error) {
	if seen[id] {
		return depPending, nil
	}
	seen[id] = true
	var st string
	err := q.QueryRowContext(ctx, "SELECT status FROM tasks WHERE id=?", id).Scan(&st)
	if err == sql.ErrNoRows {
		return depPending, nil
	}
	if err != nil {
		return depPending, err
	}
	switch st {
	case "proved":
		return depProved, nil
	case "refuted":
		return depRefuted, nil
	case "split":
		return splitChildrenVerdict(ctx, q, id, seen)
	default:
		return depPending, nil
	}
}

func splitChildrenVerdict(ctx context.Context, q taskQuerier, parentID int, seen map[int]bool) (depState, error) {
	rows, err := q.QueryContext(ctx, "SELECT id FROM tasks WHERE parent_id=? ORDER BY id ASC", parentID)
	if err != nil {
		return depPending, err
	}
	var children []int
	for rows.Next() {
		var cid int
		if err := rows.Scan(&cid); err != nil {
			rows.Close()
			return depPending, err
		}
		children = append(children, cid)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return depPending, err
	}
	rows.Close()
	if len(children) == 0 {
		return depPending, nil
	}
	anyPending, anyRefuted := false, false
	for _, cid := range children {
		v, err := depVerdict(ctx, q, cid, seen)
		if err != nil {
			return depPending, err
		}
		switch v {
		case depRefuted:
			anyRefuted = true
		case depPending:
			anyPending = true
		}
	}
	if anyRefuted {
		return depRefuted, nil
	}
	if anyPending {
		return depPending, nil
	}
	return depProved, nil
}

func taskDepsReady(ctx context.Context, q taskQuerier, deps []int) (ready bool, pending []int, refuted []int, err error) {
	if len(deps) == 0 {
		return true, nil, nil, nil
	}
	ph := make([]string, len(deps))
	args := make([]any, len(deps))
	for i, id := range deps {
		ph[i] = "?"
		args[i] = id
	}
	rows, err := q.QueryContext(ctx, "SELECT id, status FROM tasks WHERE id IN ("+strings.Join(ph, ",")+")", args...)
	if err != nil {
		return false, nil, nil, err
	}
	statusByID := make(map[int]string, len(deps))
	for rows.Next() {
		var id int
		var st string
		if err := rows.Scan(&id, &st); err != nil {
			rows.Close()
			return false, nil, nil, err
		}
		statusByID[id] = st
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return false, nil, nil, err
	}
	rows.Close()
	for _, id := range deps {
		switch st := statusByID[id]; st {
		case "proved":
			continue
		case "refuted":
			refuted = append(refuted, id)
		case "split":
			verdict, derr := splitChildrenVerdict(ctx, q, id, map[int]bool{id: true})
			if derr != nil {
				return false, nil, nil, derr
			}
			switch verdict {
			case depProved:
				continue
			case depRefuted:
				refuted = append(refuted, id)
			default:
				pending = append(pending, id)
			}
		default:
			pending = append(pending, id)
		}
	}
	return len(pending) == 0 && len(refuted) == 0, pending, refuted, nil
}

func tasksHasAssigneeCol(ctx context.Context, q taskQuerier) bool {
	rows, err := q.QueryContext(ctx, "PRAGMA table_info(tasks)")
	if err != nil {
		return false
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return false
		}
		if name == "assignee" {
			return true
		}
	}
	return false
}

func taskSelectCols(ctx context.Context, q taskQuerier) string {
	if tasksHasAssigneeCol(ctx, q) {
		return taskCols
	}
	return taskColsLegacy
}

func assigneeMatches(assignee, owner, tag string) bool {
	assignee = strings.TrimSpace(assignee)
	if assignee == "" {
		return true
	}
	if assignee == owner {
		return true
	}
	if tag != "" && strings.EqualFold(assignee, tag) {
		return true
	}
	return false
}
