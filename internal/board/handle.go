// [INPUT]: 依赖 database/sql、modernc.org/sqlite 纯 Go SQLite 驱动与同包错误/类型定义
// [OUTPUT]: 提供 openBoard（user_version 只读快路径）、openBoardReadOnly（immutable/mode=ro 只读连接与缺失哨兵 errNoBoardDB）、parseLegacyRow、withTx 事务重试、ensureSchema 按需迁移、CheckpointWAL 与单调 RFC3339Nano updated_at 生成器
// [POS]: internal/board 的存储连接与 Schema 生命周期底座，供 posts/tasks/mirror 调用；只读路径不建库、不建 WAL/SHM、不跑迁移
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package board

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/rand"
	_ "modernc.org/sqlite"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

var validTaskStatuses = []string{"open", "claimed", "proved", "refuted", "split"}

const boardSchemaVersion = 2

var verifyTimeout = 300 * time.Second

var updatedAtNano atomic.Int64

// nextUpdatedAt returns a strictly increasing RFC3339Nano timestamp for task
// updated_at so optimistic TOCTOU checks never collide within the same second.
func nextUpdatedAt() string {
	for {
		prev := updatedAtNano.Load()
		now := time.Now().UnixNano()
		if now <= prev {
			now = prev + 1
		}
		if updatedAtNano.CompareAndSwap(prev, now) {
			return time.Unix(0, now).Format("2006-01-02T15:04:05.999999999-07:00")
		}
	}
}

type bErr struct {
	msg      string
	sentinel error
}

func (e *bErr) Error() string { return e.msg }
func (e *bErr) Unwrap() error { return e.sentinel }

func errf(format string, a ...any) error { return &bErr{msg: fmt.Sprintf(format, a...)} }
func conflictf(format string, a ...any) error {
	return &bErr{msg: fmt.Sprintf(format, a...), sentinel: ErrConflict}
}
func verifyf(format string, a ...any) error {
	return &bErr{msg: fmt.Sprintf(format, a...), sentinel: ErrVerifyFailed}
}

func nowISO() string {
	return time.Now().Format("2006-01-02T15:04:05-07:00")
}

func compactText(text string, limit int) string {
	one := strings.Join(strings.Fields(text), " ")
	if limit > 0 {
		r := []rune(one)
		if len(r) > limit {
			n := limit - 1
			if n < 1 {
				n = 1
			}
			return string(r[:n]) + "…"
		}
	}
	return one
}

func topicName(rootDir string) string {
	c := filepath.Clean(rootDir)
	b := filepath.Base(c)
	if b == "." || b == string(filepath.Separator) {
		return ""
	}
	return b
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func isBusy(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "locked") || strings.Contains(msg, "busy")
}

func backoff(attempt int) {
	d := math.Min(0.25, 0.01*float64(attempt)) + rand.Float64()*0.02
	time.Sleep(time.Duration(d * float64(time.Second)))
}

type handle struct {
	root string
	db   *sql.DB
	conn *sql.Conn
}

func (h *handle) Close() {
	if h.conn != nil {
		_ = h.conn.Close()
	}
	if h.db != nil {
		_ = h.db.Close()
	}
}

var errNoBoardDB = errors.New("board.db missing")

func hasActiveWAL(dbPath string) bool {
	if fi, err := os.Stat(dbPath + "-wal"); err == nil && !fi.IsDir() && fi.Size() > 0 {
		return true
	}
	if fi, err := os.Stat(dbPath + "-shm"); err == nil && !fi.IsDir() {
		return true
	}
	return false
}

func readOnlyBoardDSN(rootDir, dbPath string) string {
	u := &url.URL{Scheme: "file", Path: filepath.ToSlash(dbPath)}
	q := u.Query()
	q.Set("mode", "ro")
	_, lockErr := os.Stat(filepath.Join(rootDir, "lock"))
	lockActive := lockErr == nil
	if hasActiveWAL(dbPath) || lockActive {
		q.Set("_busy_timeout", "5000")
	} else {
		q.Set("immutable", "1")
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// openBoardReadOnly opens an existing board.db without creating files, WAL/SHM
// sidecars, or running schema/legacy migrations. It returns errNoBoardDB when
// board.db is absent or empty.
func openBoardReadOnly(rootDir string) (*handle, error) {
	dbPath := filepath.Join(rootDir, "board.db")
	fi, err := os.Stat(dbPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, errNoBoardDB
		}
		return nil, err
	}
	if fi.IsDir() || fi.Size() == 0 {
		return nil, errNoBoardDB
	}
	db, err := sql.Open("sqlite", readOnlyBoardDSN(rootDir, dbPath))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	conn, err := db.Conn(context.Background())
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	return &handle{root: rootDir, db: db, conn: conn}, nil
}

func openHandle(rootDir string) (*handle, error) {
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(rootDir, "board.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	conn, err := db.Conn(context.Background())
	if err != nil {
		_ = db.Close()
		return nil, err
	}
	h := &handle{root: rootDir, db: db, conn: conn}
	ctx := context.Background()
	if _, err := conn.ExecContext(ctx, "PRAGMA busy_timeout=30000"); err != nil {
		h.Close()
		return nil, err
	}
	var jm string
	if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&jm); err != nil {
		h.Close()
		return nil, err
	}
	if !strings.EqualFold(jm, "wal") {
		if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode=WAL").Scan(&jm); err != nil {
			h.Close()
			return nil, err
		}
	}
	if _, err := conn.ExecContext(ctx, "PRAGMA synchronous=NORMAL"); err != nil {
		h.Close()
		return nil, err
	}
	if _, err := conn.ExecContext(ctx, "PRAGMA foreign_keys=ON"); err != nil {
		h.Close()
		return nil, err
	}
	return h, nil
}

func withTx[T any](h *handle, fn func(*sql.Conn) (T, error)) (T, error) {
	var zero T
	deadline := time.Now().Add(30 * time.Second)
	attempt := 0
	ctx := context.Background()
	for {
		if _, err := h.conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
			if isBusy(err) && time.Now().Before(deadline) {
				attempt++
				backoff(attempt)
				continue
			}
			return zero, err
		}
		res, ferr := fn(h.conn)
		if ferr != nil {
			_, _ = h.conn.ExecContext(ctx, "ROLLBACK")
			if isBusy(ferr) && time.Now().Before(deadline) {
				attempt++
				backoff(attempt)
				continue
			}
			return zero, ferr
		}
		if _, cerr := h.conn.ExecContext(ctx, "COMMIT"); cerr != nil {
			_, _ = h.conn.ExecContext(ctx, "ROLLBACK")
			if isBusy(cerr) && time.Now().Before(deadline) {
				attempt++
				backoff(attempt)
				continue
			}
			return zero, cerr
		}
		return res, nil
	}
}

type legacyPost struct {
	Seq     *json.Number
	Time    any
	From    any
	Author  any
	Topic   any
	Kind    any
	ReplyTo any
	TaskID  any
	Body    any
	Text    any
}

func pyTruthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i != 0
		}
		if f, err := x.Float64(); err == nil {
			return f != 0
		}
		return x.String() != ""
	case float64:
		return x != 0
	}
	return true
}

func pyStr(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case json.Number:
		return x.String()
	case bool:
		if x {
			return "True"
		}
		return "False"
	case float64:
		return strconv.FormatFloat(x, 'g', -1, 64)
	}
	return fmt.Sprint(v)
}

func anyIntPtr(v any) *int {
	switch x := v.(type) {
	case nil:
		return nil
	case json.Number:
		if i, err := x.Int64(); err == nil {
			n := int(i)
			return &n
		}
		if f, err := x.Float64(); err == nil {
			n := int(f)
			return &n
		}
	case float64:
		n := int(x)
		return &n
	case bool:
		n := 0
		if x {
			n = 1
		}
		return &n
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return &n
		}
	}
	return nil
}

// ensureSchema fast-paths already-initialized boards with a single read-only
// PRAGMA user_version check; DDL and column backfill only run when the stored
// schema version is below boardSchemaVersion. Legacy board.jsonl import is only
// attempted when that file actually exists on disk.
func ensureSchema(h *handle) error {
	ctx := context.Background()
	var ver int
	if err := h.conn.QueryRowContext(ctx, "PRAGMA user_version").Scan(&ver); err != nil {
		return err
	}
	if ver < boardSchemaVersion {
		if err := migrateSchema(h); err != nil {
			return err
		}
	}
	return importLegacyJSONL(h)
}

func migrateSchema(h *handle) error {
	_, err := withTx(h, func(c *sql.Conn) (struct{}, error) {
		ctx := context.Background()
		stmts := []string{
			`CREATE TABLE IF NOT EXISTS posts (
				seq      INTEGER PRIMARY KEY AUTOINCREMENT,
				time     TEXT NOT NULL,
				author   TEXT NOT NULL,
				topic    TEXT NOT NULL,
				kind     TEXT NOT NULL DEFAULT 'post',
				reply_to INTEGER,
				task_id  INTEGER,
				body     TEXT NOT NULL
			)`,
			`CREATE INDEX IF NOT EXISTS idx_posts_kind ON posts(kind)`,
			`CREATE INDEX IF NOT EXISTS idx_posts_task ON posts(task_id)`,
			`CREATE TABLE IF NOT EXISTS tasks (
				id         INTEGER PRIMARY KEY AUTOINCREMENT,
				parent_id  INTEGER,
				title      TEXT NOT NULL,
				body       TEXT NOT NULL DEFAULT '',
				status     TEXT NOT NULL DEFAULT 'open',
				owner      TEXT NOT NULL DEFAULT '',
				assignee   TEXT NOT NULL DEFAULT '',
				result     TEXT NOT NULL DEFAULT '',
				verify_cmd TEXT NOT NULL DEFAULT '',
				verify_cwd TEXT NOT NULL DEFAULT '',
				depends_on TEXT NOT NULL DEFAULT '',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`,
		}
		for _, s := range stmts {
			if _, err := c.ExecContext(ctx, s); err != nil {
				return struct{}{}, err
			}
		}
		rows, err := c.QueryContext(ctx, "PRAGMA table_info(tasks)")
		if err != nil {
			return struct{}{}, err
		}
		hasVerifyCWD := false
		hasDependsOn := false
		hasAssignee := false
		for rows.Next() {
			var cid int
			var name, ctype string
			var notnull int
			var dflt sql.NullString
			var pk int
			if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
				rows.Close()
				return struct{}{}, err
			}
			if name == "verify_cwd" {
				hasVerifyCWD = true
			}
			if name == "depends_on" {
				hasDependsOn = true
			}
			if name == "assignee" {
				hasAssignee = true
			}
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return struct{}{}, err
		}
		rows.Close()
		if !hasVerifyCWD {
			if _, err := c.ExecContext(ctx, "ALTER TABLE tasks ADD COLUMN verify_cwd TEXT NOT NULL DEFAULT ''"); err != nil {
				return struct{}{}, err
			}
		}
		if !hasDependsOn {
			if _, err := c.ExecContext(ctx, "ALTER TABLE tasks ADD COLUMN depends_on TEXT NOT NULL DEFAULT ''"); err != nil {
				return struct{}{}, err
			}
		}
		if !hasAssignee {
			if _, err := c.ExecContext(ctx, "ALTER TABLE tasks ADD COLUMN assignee TEXT NOT NULL DEFAULT ''"); err != nil {
				return struct{}{}, err
			}
		}
		if _, err := c.ExecContext(ctx, "CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)"); err != nil {
			return struct{}{}, err
		}
		if _, err := c.ExecContext(ctx, "CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)"); err != nil {
			return struct{}{}, err
		}
		if _, err := c.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", boardSchemaVersion)); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, nil
	})
	return err
}

// parseLegacyRow maps one board.jsonl object to a Post plus its explicit seq
// (0 when absent). It returns ok=false for non-object input.
func parseLegacyRow(o map[string]any, rootDir, defaultTS string) (Post, int, bool) {
	if o == nil {
		return Post{}, 0, false
	}
	seqInt := 0
	if seqVal, hasSeq := o["seq"]; hasSeq {
		if num, ok := seqVal.(json.Number); ok {
			if i, err := num.Int64(); err == nil && i > 0 {
				seqInt = int(i)
			}
		}
	}
	ts := defaultTS
	if pyTruthy(o["time"]) {
		ts = pyStr(o["time"])
	}
	author := "?"
	if pyTruthy(o["from"]) {
		author = pyStr(o["from"])
	} else if pyTruthy(o["author"]) {
		author = pyStr(o["author"])
	}
	topic := topicName(rootDir)
	if pyTruthy(o["topic"]) {
		topic = pyStr(o["topic"])
	}
	kind := "post"
	if pyTruthy(o["kind"]) {
		kind = pyStr(o["kind"])
	}
	replyTo := anyIntPtr(o["reply_to"])
	taskID := anyIntPtr(o["task_id"])
	body := ""
	if bv, ok := o["body"]; ok && bv != nil {
		body = pyStr(bv)
	} else if pyTruthy(o["text"]) {
		body = pyStr(o["text"])
	}
	return Post{Seq: seqInt, Time: ts, Author: author, Topic: topic, Kind: kind, ReplyTo: replyTo, TaskID: taskID, Body: body, Text: body}, seqInt, true
}

// importLegacyJSONL migrates board.jsonl rows into an empty posts table. It
// returns immediately without querying posts when no legacy file exists; the
// count probe is read-only so populated boards never take a write lock.
func importLegacyJSONL(h *handle) error {
	rootDir := h.root
	jsonlPath := filepath.Join(rootDir, "board.jsonl")
	if !fileExists(jsonlPath) {
		return nil
	}
	ctx := context.Background()
	var cnt int
	if err := h.conn.QueryRowContext(ctx, "SELECT COUNT(*) FROM posts").Scan(&cnt); err != nil {
		return err
	}
	if cnt != 0 {
		return nil
	}
	raw, err := os.ReadFile(jsonlPath)
	if err != nil {
		return err
	}
	_, err = withTx(h, func(c *sql.Conn) (struct{}, error) {
		ctx := context.Background()
		var again int
		if err := c.QueryRowContext(ctx, "SELECT COUNT(*) FROM posts").Scan(&again); err != nil {
			return struct{}{}, err
		}
		if again != 0 {
			return struct{}{}, nil
		}
		maxSeq := 0
		for _, line := range strings.Split(string(raw), "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			dec := json.NewDecoder(strings.NewReader(line))
			dec.UseNumber()
			var o map[string]any
			if err := dec.Decode(&o); err != nil || o == nil {
				continue
			}
			p, seqInt, ok := parseLegacyRow(o, rootDir, nowISO())
			if !ok {
				continue
			}
			if seqInt > 0 {
				if _, err := c.ExecContext(ctx, "INSERT OR IGNORE INTO posts(seq, time, author, topic, kind, reply_to, task_id, body) VALUES(?,?,?,?,?,?,?,?)", seqInt, p.Time, p.Author, p.Topic, p.Kind, nullInt(p.ReplyTo), nullInt(p.TaskID), p.Body); err != nil {
					return struct{}{}, err
				}
				if seqInt > maxSeq {
					maxSeq = seqInt
				}
			} else {
				if _, err := c.ExecContext(ctx, "INSERT INTO posts(time, author, topic, kind, reply_to, task_id, body) VALUES(?,?,?,?,?,?,?)", p.Time, p.Author, p.Topic, p.Kind, nullInt(p.ReplyTo), nullInt(p.TaskID), p.Body); err != nil {
					return struct{}{}, err
				}
			}
		}
		if maxSeq > 0 {
			if _, err := c.ExecContext(ctx, "INSERT OR REPLACE INTO sqlite_sequence(name, seq) VALUES('posts', MAX(?, COALESCE((SELECT seq FROM sqlite_sequence WHERE name='posts'), 0)))", maxSeq); err != nil {
				return struct{}{}, err
			}
		}
		return struct{}{}, nil
	})
	return err
}

// CheckpointWAL runs PRAGMA wal_checkpoint(TRUNCATE) on an idle topic's board.db
// to reclaim WAL space. Non-zero busy means another connection blocked truncation.
func CheckpointWAL(rootDir string) error {
	if !fileExists(filepath.Join(rootDir, "board.db")) {
		return nil
	}
	h, err := openHandle(rootDir)
	if err != nil {
		return err
	}
	defer h.Close()
	var busy, logFrames, checkpointed int
	if err := h.conn.QueryRowContext(context.Background(), "PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logFrames, &checkpointed); err != nil {
		return err
	}
	if busy != 0 {
		return fmt.Errorf("wal_checkpoint busy=%d", busy)
	}
	return nil
}

func openBoard(rootDir string) (*handle, error) {
	h, err := openHandle(rootDir)
	if err != nil {
		return nil, err
	}
	if err := ensureSchema(h); err != nil {
		h.Close()
		return nil, err
	}
	return h, nil
}

func nullInt(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}
