// [INPUT]: 依赖 compress/gzip、internal/board 的 CheckpointWAL、internal/store 话题互斥锁与状态读取、同包 ops_common.go
// [OUTPUT]: 提供 gcCompressAndCheckpoint 空闲话题日志原子 gzip 压缩（保留原 mtime、自愈残留 .log+.log.gz 双份）与 board.db WAL 回收报告器
// [POS]: internal/cmd 的 gc --compress-days 存储自治执行层，由 ops_running_gc.go 的 cmdGC 调用；--yes 时持话题互斥锁串行压缩与回收
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package cmd

import (
	"compress/gzip"
	"fmt"
	"github.com/exposir/agent-peer/internal/board"
	"github.com/exposir/agent-peer/internal/store"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type gcCompressSummary struct {
	logs     int
	walCount int
}

// gcCompressAndCheckpoint compresses raw/*.log older than days for idle topics
// and checkpoints their board.db WALs. When yes is false it only reports.
func (a *App) gcCompressAndCheckpoint(topicsDir string, days int, yes bool, onlyTopic string) gcCompressSummary {
	cutoff := time.Duration(days) * 24 * time.Hour
	logMark, walMark := "可压缩", "可回收"
	if yes {
		logMark, walMark = "已压缩", "已回收"
	}
	var sum gcCompressSummary
	for _, t := range opsGlobNames(topicsDir) {
		if onlyTopic != "" && t != onlyTopic {
			continue
		}
		d := filepath.Join(topicsDir, t)
		if !opsIsDir(d) || !opsIsFile(filepath.Join(d, "meta")) {
			continue
		}
		if _, alive := store.LockAlive(d); alive {
			continue
		}
		if st := store.StateRead(d); st != nil && st.Status == "running" {
			continue
		}
		process := func() {
			sum.logs += a.gcCompressTopicLogs(d, days, cutoff, yes, logMark)
			sum.walCount += a.gcCheckpointTopicWAL(d, yes, walMark)
		}
		if !yes {
			process()
			continue
		}
		if !gcTopicNeedsCompressOrWAL(d, cutoff) {
			continue
		}
		lockDir := filepath.Join(d, "lock")
		if !store.TryMutex(lockDir, a.Stderr) {
			continue
		}
		process()
		_ = os.RemoveAll(lockDir)
	}
	return sum
}

func gcTopicNeedsCompressOrWAL(topicDir string, cutoff time.Duration) bool {
	if walInfo, err := os.Stat(filepath.Join(topicDir, "board.db-wal")); err == nil && walInfo.Mode().IsRegular() && walInfo.Size() > 0 {
		return true
	}
	rawDir := filepath.Join(topicDir, "raw")
	for _, name := range opsGlobNames(rawDir) {
		if !strings.HasSuffix(name, ".log") {
			continue
		}
		if fi, err := os.Stat(filepath.Join(rawDir, name)); err == nil && fi.Mode().IsRegular() && time.Since(fi.ModTime()) > cutoff {
			return true
		}
	}
	return false
}

func (a *App) gcCompressTopicLogs(topicDir string, days int, cutoff time.Duration, yes bool, mark string) int {
	rawDir := filepath.Join(topicDir, "raw")
	rawMod := time.Time{}
	rawModOK := false
	if fi, err := os.Stat(rawDir); err == nil && fi.IsDir() {
		rawMod = fi.ModTime()
		rawModOK = true
	}
	count := 0
	for _, name := range opsGlobNames(rawDir) {
		if !strings.HasSuffix(name, ".log") {
			continue
		}
		src := filepath.Join(rawDir, name)
		fi, err := os.Stat(src)
		if err != nil || !fi.Mode().IsRegular() || time.Since(fi.ModTime()) <= cutoff {
			continue
		}
		dst := src + ".gz"
		if opsIsFile(dst) {
			if !yes {
				a.outf("日志压缩（%s）：%s（残留 .log 与 %s 并存，超过 %d 天未修改）", mark, src, dst, days)
				count++
				continue
			}
			if verr := verifyGzipFile(dst, fi.Size()); verr == nil {
				if rerr := os.Remove(src); rerr != nil {
					a.errf("peer: 清理残留日志失败：%s：%v", src, rerr)
					continue
				}
				a.outf("日志压缩（%s）：%s（已有完整 %s，清理残留 .log）", mark, dst, dst)
				count++
				continue
			}
			if rerr := os.Remove(dst); rerr != nil {
				a.errf("peer: 移除损坏压缩日志失败：%s：%v", dst, rerr)
				continue
			}
		}
		if !yes {
			a.outf("日志压缩（%s）：%s（%d 字节，超过 %d 天未修改）", mark, src, fi.Size(), days)
			count++
			continue
		}
		gzSize, cerr := compressLogAtomic(src, dst, fi)
		if cerr != nil {
			a.errf("peer: 压缩日志失败：%s：%v", src, cerr)
			continue
		}
		a.outf("日志压缩（%s）：%s（%d → %d 字节，超过 %d 天未修改）", mark, dst, fi.Size(), gzSize, days)
		count++
	}
	if yes && count > 0 && rawModOK {
		_ = os.Chtimes(rawDir, rawMod, rawMod)
	}
	return count
}

func (a *App) gcCheckpointTopicWAL(topicDir string, yes bool, mark string) int {
	dbPath := filepath.Join(topicDir, "board.db")
	if !opsIsFile(dbPath) {
		return 0
	}
	walPath := dbPath + "-wal"
	fi, err := os.Stat(walPath)
	if err != nil || fi.IsDir() || fi.Size() == 0 {
		return 0
	}
	if !yes {
		a.outf("WAL 回收（%s）：%s（board.db-wal %d 字节）", mark, dbPath, fi.Size())
		return 1
	}
	if cerr := board.CheckpointWAL(topicDir); cerr != nil {
		a.errf("peer: WAL 回收失败：%s：%v", dbPath, cerr)
		return 0
	}
	after := int64(0)
	if fi2, err2 := os.Stat(walPath); err2 == nil && !fi2.IsDir() {
		after = fi2.Size()
	}
	a.outf("WAL 回收（%s）：%s（board.db-wal %d → %d 字节）", mark, dbPath, fi.Size(), after)
	return 1
}

// compressLogAtomic writes src through gzip into a same-dir temp file, verifies
// the gzip stream round-trips to the exact original size, renames to dst, and
// only then removes the original log.
func compressLogAtomic(src, dst string, fi os.FileInfo) (int64, error) {
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	tmp, err := os.CreateTemp(filepath.Dir(src), "."+filepath.Base(src)+".gz-*")
	if err != nil {
		return 0, err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	zw := gzip.NewWriter(tmp)
	if _, err := io.Copy(zw, in); err != nil {
		_ = zw.Close()
		cleanup()
		return 0, err
	}
	if err := zw.Close(); err != nil {
		cleanup()
		return 0, err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return 0, err
	}
	if err := tmp.Chmod(fi.Mode().Perm()); err != nil {
		cleanup()
		return 0, err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return 0, err
	}
	if err := verifyGzipFile(tmpName, fi.Size()); err != nil {
		_ = os.Remove(tmpName)
		return 0, err
	}
	if err := os.Chtimes(tmpName, fi.ModTime(), fi.ModTime()); err != nil {
		_ = os.Remove(tmpName)
		return 0, err
	}
	gfi, err := os.Stat(tmpName)
	if err != nil {
		_ = os.Remove(tmpName)
		return 0, err
	}
	if err := os.Rename(tmpName, dst); err != nil {
		_ = os.Remove(tmpName)
		return 0, err
	}
	if err := os.Remove(src); err != nil {
		return gfi.Size(), err
	}
	return gfi.Size(), nil
}

func verifyGzipFile(path string, wantSize int64) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	n, copyErr := io.Copy(io.Discard, zr)
	closeErr := zr.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	if n != wantSize {
		return fmt.Errorf("gzip 校验大小不符：%d != %d", n, wantSize)
	}
	return nil
}
