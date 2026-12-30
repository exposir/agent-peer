// [INPUT]: 依赖同包 openBoard/openBoardReadOnly、tasks_dag.go、withTx、insertPost、mirrorTasksJSON、nextUpdatedAt 及 internal/proc 的 VerifyEnv/RunShell
// [OUTPUT]: 提供 TaskAdd、TaskAddDeps、TaskAddAssigned、TaskClaim、TaskClaimFor、TaskUpdate（进程组隔离验证门禁）与 FailUnsatisfiableTasks（只读快路径探测）
// [POS]: internal/board 的任务池状态机与验证门禁执行层，守护原子亲和认领、零写锁证伪传播与纳秒级 TOCTOU 防护
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package board

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"github.com/exposir/agent-peer/internal/proc"
	"os"
	"strings"
	"time"
)

const (
	taskCols       = "id, parent_id, depends_on, title, body, status, owner, assignee, result, verify_cmd, verify_cwd, created_at, updated_at"
	taskColsLegacy = "id, parent_id, depends_on, title, body, status, owner, '' AS assignee, result, verify_cmd, verify_cwd, created_at, updated_at"
)

func scanTaskRow(sc interface{ Scan(...any) error }) (Task, error) {
	var t Task
	var parent sql.NullInt64
	var dependsRaw string
	err := sc.Scan(&t.ID, &parent, &dependsRaw, &t.Title, &t.Body, &t.Status, &t.Owner, &t.Assignee, &t.Result, &t.VerifyCmd, &t.VerifyCWD, &t.CreatedAt, &t.UpdatedAt)
	if parent.Valid {
		v := int(parent.Int64)
		t.ParentID = &v
	}
	t.DependsOn = parseDependsOn(dependsRaw)
	return t, err
}

func queryTasks(ctx context.Context, q interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, query string, args ...any) ([]Task, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tasks := make([]Task, 0)
	for rows.Next() {
		t, err := scanTaskRow(rows)
		if err != nil {
			return nil, err
		}
		tasks = append(tasks, t)
	}
	return tasks, rows.Err()
}

func getTask(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, id int) (Task, error) {
	return scanTaskRow(q.QueryRowContext(ctx, "SELECT "+taskCols+" FROM tasks WHERE id=?", id))
}

func getTaskRO(ctx context.Context, q taskQuerier, id int) (Task, error) {
	cols := taskSelectCols(ctx, q)
	return scanTaskRow(q.QueryRowContext(ctx, "SELECT "+cols+" FROM tasks WHERE id=?", id))
}

// TaskAdd mirrors board.py task-add without explicit DAG dependencies.
func TaskAdd(rootDir, title, body string, parentID *int, verifyCmd, verifyCWD, author, topic string, noPost bool) (int, error) {
	return TaskAddAssigned(rootDir, title, body, parentID, nil, "", verifyCmd, verifyCWD, author, topic, noPost)
}

// TaskAddDeps adds a task with optional DAG dependency IDs (all must exist; guaranteed acyclic by autoincrement order).
func TaskAddDeps(rootDir, title, body string, parentID *int, dependsOn []int, verifyCmd, verifyCWD, author, topic string, noPost bool) (int, error) {
	return TaskAddAssigned(rootDir, title, body, parentID, dependsOn, "", verifyCmd, verifyCWD, author, topic, noPost)
}

// TaskAddAssigned adds a task with optional DAG dependency IDs and role/worker assignee affinity.
func TaskAddAssigned(rootDir, title, body string, parentID *int, dependsOn []int, assignee, verifyCmd, verifyCWD, author, topic string, noPost bool) (int, error) {
	title = strings.TrimSpace(title)
	assignee = strings.TrimLeft(strings.TrimSpace(assignee), "@")
	if title == "" {
		return 0, errf("task add 需要标题")
	}
	if author == "" {
		author = "coordinator"
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return 0, err
	}
	defer h.Close()
	depNorm := parseDependsOn(formatDependsOn(dependsOn))
	depCSV := formatDependsOn(depNorm)
	createdAt := nowISO()
	updatedAt := nextUpdatedAt()
	tid, err := withTx(h, func(c *sql.Conn) (int, error) {
		ctx := context.Background()
		if parentID != nil {
			var exists int
			err := c.QueryRowContext(ctx, "SELECT id FROM tasks WHERE id=?", *parentID).Scan(&exists)
			if err == sql.ErrNoRows {
				return 0, errf("父任务 #%d 不存在", *parentID)
			}
			if err != nil {
				return 0, err
			}
		}
		for _, depID := range depNorm {
			var exists int
			err := c.QueryRowContext(ctx, "SELECT id FROM tasks WHERE id=?", depID).Scan(&exists)
			if err == sql.ErrNoRows {
				return 0, errf("前置依赖任务 #%d 不存在", depID)
			}
			if err != nil {
				return 0, err
			}
		}
		res, err := c.ExecContext(ctx, "INSERT INTO tasks(parent_id, depends_on, title, body, status, owner, assignee, result, verify_cmd, verify_cwd, created_at, updated_at) VALUES(?,?,?,?,'open','',?,'',?,?,?,?)", nullInt(parentID), depCSV, title, body, assignee, verifyCmd, verifyCWD, createdAt, updatedAt)
		if err != nil {
			return 0, err
		}
		id, err := res.LastInsertId()
		return int(id), err
	})
	if err != nil {
		return 0, err
	}
	if !noPost {
		var metaParts []string
		if parentID != nil {
			metaParts = append(metaParts, fmt.Sprintf("子任务，parent=#%d", *parentID))
		}
		if len(depNorm) > 0 {
			metaParts = append(metaParts, fmt.Sprintf("after=%s", formatDepRefs(depNorm)))
		}
		if assignee != "" {
			metaParts = append(metaParts, fmt.Sprintf("assignee=%s", assignee))
		}
		pnote := ""
		if len(metaParts) > 0 {
			pnote = "（" + strings.Join(metaParts, "，") + "）"
		}
		text := fmt.Sprintf("新增任务 T#%d%s: %s", tid, pnote, title)
		if body != "" {
			text += "\n" + body
		}
		if _, err := insertPost(h, author, topic, "task", text, nil, &tid); err != nil {
			return 0, err
		}
	}
	if err := mirrorTasksJSON(h); err != nil {
		return 0, err
	}
	return tid, nil
}

// TaskClaim mirrors board.py task-claim, enforcing DAG depends_on readiness atomically.
func TaskClaim(rootDir, owner, topic string, taskID *int) (Task, error) {
	return TaskClaimFor(rootDir, owner, "", topic, taskID)
}

// TaskClaimFor atomically claims an open DAG-ready task honoring assignee affinity:
// tasks with a non-empty assignee may only be claimed by a matching owner or tag,
// and automatic claims prefer tasks assigned to this worker before unassigned tasks.
func TaskClaimFor(rootDir, owner, tag, topic string, taskID *int) (Task, error) {
	owner = strings.TrimSpace(owner)
	tag = strings.TrimSpace(tag)
	if owner == "" {
		return Task{}, errf("task claim 需要 --owner")
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return Task{}, err
	}
	defer h.Close()
	ts := nextUpdatedAt()
	type claimRes struct {
		task     Task
		found    bool
		blockMsg string
	}
	cr, err := withTx(h, func(c *sql.Conn) (claimRes, error) {
		ctx := context.Background()
		if taskID != nil {
			cur, gerr := getTask(ctx, c, *taskID)
			if gerr == sql.ErrNoRows {
				return claimRes{found: false}, nil
			}
			if gerr != nil {
				return claimRes{}, gerr
			}
			if cur.Status != "open" {
				return claimRes{found: false}, nil
			}
			if !assigneeMatches(cur.Assignee, owner, tag) {
				return claimRes{found: false, blockMsg: fmt.Sprintf("任务 #%d 已指派给 @%s，当前成员 %s 无权认领", *taskID, cur.Assignee, owner)}, nil
			}
			ready, pending, refuted, derr := taskDepsReady(ctx, c, cur.DependsOn)
			if derr != nil {
				return claimRes{}, derr
			}
			if !ready {
				var parts []string
				if len(pending) > 0 {
					parts = append(parts, "等待 "+formatDepRefs(pending))
				}
				if len(refuted) > 0 {
					parts = append(parts, "前置已驳回 "+formatDepRefs(refuted))
				}
				return claimRes{found: false, blockMsg: fmt.Sprintf("任务 #%d 前置依赖未就绪（%s）", *taskID, strings.Join(parts, "；"))}, nil
			}
			res, err := c.ExecContext(ctx, "UPDATE tasks SET status='claimed', owner=?, updated_at=? WHERE id=? AND status='open'", owner, ts, *taskID)
			if err != nil {
				return claimRes{}, err
			}
			n, _ := res.RowsAffected()
			if n == 0 {
				return claimRes{found: false}, nil
			}
			t, err := getTask(ctx, c, *taskID)
			if err != nil {
				return claimRes{}, err
			}
			return claimRes{task: t, found: true}, nil
		}
		openTasks, qerr := queryTasks(ctx, c,
			"SELECT "+taskCols+" FROM tasks WHERE status='open' AND (assignee='' OR assignee=? OR (? != '' AND lower(assignee)=lower(?))) ORDER BY CASE WHEN assignee != '' THEN 0 ELSE 1 END ASC, CASE WHEN parent_id IS NULL THEN 0 ELSE 1 END DESC, id ASC",
			owner, tag, tag)
		if qerr != nil {
			return claimRes{}, qerr
		}
		blockedCount := 0
		for _, cand := range openTasks {
			ready, _, _, derr := taskDepsReady(ctx, c, cand.DependsOn)
			if derr != nil {
				return claimRes{}, derr
			}
			if !ready {
				blockedCount++
				continue
			}
			res, err := c.ExecContext(ctx, "UPDATE tasks SET status='claimed', owner=?, updated_at=? WHERE id=? AND status='open'", owner, ts, cand.ID)
			if err != nil {
				return claimRes{}, err
			}
			n, _ := res.RowsAffected()
			if n == 0 {
				continue
			}
			t, err := getTask(ctx, c, cand.ID)
			if err != nil {
				return claimRes{}, err
			}
			return claimRes{task: t, found: true}, nil
		}
		if blockedCount > 0 {
			return claimRes{found: false, blockMsg: fmt.Sprintf("当前无依赖已就绪的 open 任务（%d 个任务正等待前置依赖）", blockedCount)}, nil
		}
		return claimRes{found: false}, nil
	})
	if err != nil {
		return Task{}, err
	}
	if !cr.found {
		if cr.blockMsg != "" {
			return Task{}, conflictf("%s", cr.blockMsg)
		}
		if taskID != nil {
			return Task{}, conflictf("任务 #%d 不可认领（不存在或已被认领）", *taskID)
		}
		return Task{}, conflictf("当前没有可认领的 open 任务")
	}
	claimed := cr.task
	if _, err := insertPost(h, owner, topic, "claim", fmt.Sprintf("认领任务 T#%d: %s", claimed.ID, claimed.Title), nil, &claimed.ID); err != nil {
		return Task{}, err
	}
	if err := mirrorTasksJSON(h); err != nil {
		return Task{}, err
	}
	return claimed, nil
}

func splitLinesPy(s string) []string {
	var lines []string
	var cur strings.Builder
	r := []rune(s)
	for i := 0; i < len(r); i++ {
		c := r[i]
		switch c {
		case '\r':
			if i+1 < len(r) && r[i+1] == '\n' {
				i++
			}
			lines = append(lines, cur.String())
			cur.Reset()
		case '\n', '\v', '\f', '\x1c', '\x1d', '\x1e', '\x85', '\u2028', '\u2029':
			lines = append(lines, cur.String())
			cur.Reset()
		default:
			cur.WriteRune(c)
		}
	}
	if cur.Len() > 0 {
		lines = append(lines, cur.String())
	}
	return lines
}

// TaskUpdate mirrors board.py task-update, including verify_cmd gating and TOCTOU protection.
func TaskUpdate(rootDir string, taskID int, status, owner, result, topic, fallbackCWD string) (Task, error) {
	if status == "done" {
		status = "proved"
	}
	if status != "proved" && status != "refuted" && status != "open" {
		return Task{}, errf("无效任务状态：%s", status)
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return Task{}, err
	}
	defer h.Close()
	ctx := context.Background()
	row0, err := getTask(ctx, h.conn, taskID)
	if err == sql.ErrNoRows {
		return Task{}, errf("任务 #%d 不存在", taskID)
	}
	if err != nil {
		return Task{}, err
	}
	verifyNote := ""
	ranVerify := false
	if status == "proved" && row0.VerifyCmd != "" {
		ranVerify = true
		vcmd := row0.VerifyCmd
		vcwd := row0.VerifyCWD
		if vcwd == "" {
			vcwd = fallbackCWD
		}
		if vcwd == "" {
			vcwd, _ = os.Getwd()
		}
		authorForVerify := owner
		if authorForVerify == "" {
			authorForVerify = row0.Owner
		}
		if authorForVerify == "" {
			authorForVerify = "verify"
		}
		vres, runErr := proc.RunShell(context.Background(), vcwd, vcmd, true, verifyTimeout)
		if runErr != nil {
			return Task{}, runErr
		}
		if vres.TimedOut {
			secs := int(verifyTimeout / time.Second)
			if secs <= 0 {
				secs = 1
			}
			vmsg := fmt.Sprintf("任务 T#%d 验证命令超时（>%ds）：%s", taskID, secs, vcmd)
			if _, err := insertPost(h, authorForVerify, topic, "verify", "FAIL "+vmsg, nil, &taskID); err != nil {
				return Task{}, err
			}
			return Task{}, verifyf("%s", vmsg)
		}
		rc := vres.ExitCode
		vout := strings.TrimSpace(vres.Output)
		if rc != 0 {
			tail := "(no output)"
			if vout != "" {
				lines := splitLinesPy(vout)
				if len(lines) > 20 {
					lines = lines[len(lines)-20:]
				}
				tail = strings.Join(lines, "\n")
			}
			_, _ = insertPost(h, authorForVerify, topic, "verify", fmt.Sprintf("FAIL 任务 T#%d 未通过验证门禁（rc=%d，cmd=%s）：\n%s", taskID, rc, vcmd, tail), nil, &taskID)
			return Task{}, verifyf("任务 T#%d 未通过 verify_cmd（rc=%d），拒绝标记完成：\n%s", taskID, rc, tail)
		}
		verifyNote = fmt.Sprintf("\n[verify PASS: %s]", vcmd)
		if vout != "" {
			verifyNote += "\n" + compactText(vout, 300)
		}
	}

	ts := nextUpdatedAt()
	type updRes struct {
		state   string
		updated Task
	}
	ur, err := withTx(h, func(c *sql.Conn) (updRes, error) {
		tctx := context.Background()
		row, err := getTask(tctx, c, taskID)
		if err == sql.ErrNoRows {
			return updRes{state: "missing"}, nil
		}
		if err != nil {
			return updRes{}, err
		}
		if ranVerify && (row.Status != row0.Status || row.UpdatedAt != row0.UpdatedAt) {
			return updRes{state: "stale", updated: row}, nil
		}
		newOwner := ""
		if status != "open" {
			newOwner = owner
			if newOwner == "" {
				newOwner = row.Owner
			}
		}
		newRes := row.Result
		if result != "" {
			newRes = result
		}
		res, err := c.ExecContext(tctx, "UPDATE tasks SET status=?, owner=?, result=?, updated_at=? WHERE id=? AND status=? AND updated_at=?", status, newOwner, newRes, ts, taskID, row.Status, row.UpdatedAt)
		if err != nil {
			return updRes{}, err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return updRes{state: "stale", updated: row}, nil
		}
		updated, err := getTask(tctx, c, taskID)
		if err != nil {
			return updRes{}, err
		}
		return updRes{state: "ok", updated: updated}, nil
	})
	if err != nil {
		return Task{}, err
	}
	if ur.state == "missing" {
		return Task{}, errf("任务 #%d 不存在", taskID)
	}
	if ur.state == "stale" {
		return Task{}, conflictf("任务 T#%d 在验证期间状态已变更为 %s，拒绝覆盖为 %s", taskID, ur.updated.Status, status)
	}
	updated := ur.updated
	kindMap := map[string]string{"proved": "lemma", "refuted": "counterexample", "open": "task"}
	labelMap := map[string]string{"proved": "已完成", "refuted": "已驳回/证伪", "open": "重新开放"}
	bodyTxt := fmt.Sprintf("任务 T#%d [%s]: %s", updated.ID, labelMap[status], updated.Title)
	if result != "" {
		bodyTxt += "\n" + result
	}
	bodyTxt += verifyNote
	postAuthor := owner
	if postAuthor == "" {
		postAuthor = updated.Owner
	}
	if postAuthor == "" {
		postAuthor = "coordinator"
	}
	if _, err := insertPost(h, postAuthor, topic, kindMap[status], bodyTxt, nil, &updated.ID); err != nil {
		return Task{}, err
	}
	if err := mirrorTasksJSON(h); err != nil {
		return Task{}, err
	}
	return updated, nil
}

// FailUnsatisfiableTasks marks any open tasks whose depends_on contains a refuted task as refuted.
// A read-only probe short-circuits when board.db is absent or holds neither a refuted task nor
// an open task with dependencies, so idle polling never takes a SQLite write lock or WAL frame.
func FailUnsatisfiableTasks(rootDir, topic string) (int, error) {
	if !hasUnsatisfiableCandidate(rootDir) {
		return 0, nil
	}
	if topic == "" {
		topic = topicName(rootDir)
	}
	h, err := openBoard(rootDir)
	if err != nil {
		return 0, err
	}
	defer h.Close()
	ts := nextUpdatedAt()
	failed, err := withTx(h, func(c *sql.Conn) (int, error) {
		ctx := context.Background()
		rows, err := c.QueryContext(ctx, "SELECT id, depends_on FROM tasks WHERE status='open' AND depends_on != '' ORDER BY id ASC")
		if err != nil {
			return 0, err
		}
		type openDep struct {
			id   int
			deps []int
		}
		var candidates []openDep
		for rows.Next() {
			var id int
			var depCSV string
			if err := rows.Scan(&id, &depCSV); err != nil {
				rows.Close()
				return 0, err
			}
			deps := parseDependsOn(depCSV)
			if len(deps) > 0 {
				candidates = append(candidates, openDep{id: id, deps: deps})
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return 0, err
		}
		rows.Close()
		totalFailed := 0
		for {
			roundFailed := 0
			var next []openDep
			for _, cand := range candidates {
				_, _, refuted, derr := taskDepsReady(ctx, c, cand.deps)
				if derr != nil {
					return totalFailed, derr
				}
				if len(refuted) > 0 {
					reason := fmt.Sprintf("上游依赖 %s 已驳回/证伪，自动中止", formatDepRefs(refuted))
					if _, uerr := c.ExecContext(ctx, "UPDATE tasks SET status='refuted', result=?, updated_at=? WHERE id=? AND status='open'", reason, ts, cand.id); uerr != nil {
						return totalFailed, uerr
					}
					roundFailed++
					totalFailed++
				} else {
					next = append(next, cand)
				}
			}
			if roundFailed == 0 {
				break
			}
			candidates = next
		}
		return totalFailed, nil
	})
	if err != nil {
		return 0, err
	}
	if failed > 0 {
		_ = mirrorTasksJSON(h)
	}
	return failed, nil
}

// hasUnsatisfiableCandidate performs a read-only probe: only a refuted task or an open
// task with depends_on can seed a cascade. Missing board.db returns false; any probe
// failure falls through to the writer path so existing error semantics stay intact.
func hasUnsatisfiableCandidate(rootDir string) bool {
	h, err := openBoardReadOnly(rootDir)
	if errors.Is(err, errNoBoardDB) {
		return false
	}
	if err != nil {
		return true
	}
	defer h.Close()
	var need int
	if err := h.conn.QueryRowContext(context.Background(),
		"SELECT EXISTS(SELECT 1 FROM tasks WHERE status='refuted') OR EXISTS(SELECT 1 FROM tasks WHERE status='open' AND depends_on != '')").Scan(&need); err != nil {
		return true
	}
	return need != 0
}
