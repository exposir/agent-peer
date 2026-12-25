// [INPUT]: 依赖标准库 io/os
// [OUTPUT]: 提供 TailReadBytes 常量、ReadTail 有界尾读与 DropPartialFirstLine 行边界裁剪器
// [POS]: internal/proc 的 O(1) 大日志尾读底座，供 QuotaLine、cmdRunning 与诊断尾输出复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

package proc

import (
	"io"
	"os"
)

// TailReadBytes is the bounded tail window used for log inspection (64 KiB).
const TailReadBytes = 64 << 10

// ReadTail reads at most maxBytes from the end of path after sizing the file
// with os.Stat + Seek, so multi-MB logs never load fully into memory.
func ReadTail(path string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = TailReadBytes
	}
	st, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if st.IsDir() {
		return nil, os.ErrInvalid
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	offset := int64(0)
	if st.Size() > maxBytes {
		offset = st.Size() - maxBytes
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil, err
	}
	return io.ReadAll(f)
}

// DropPartialFirstLine discards bytes through the first newline so a tail
// window that began mid-line yields whole lines only.
func DropPartialFirstLine(b []byte) []byte {
	for i, c := range b {
		if c == '\n' {
			return b[i+1:]
		}
	}
	return nil
}
