package worktree

import (
	"os"
	"path/filepath"
	"testing"
)

func BenchmarkReadRepoHeadSHAPureGo(b *testing.B) {
	dir := b.TempDir()
	dotGit := filepath.Join(dir, ".git")
	_ = os.MkdirAll(filepath.Join(dotGit, "refs", "heads"), 0o755)
	const fakeSHA = "0123456789abcdef0123456789abcdef01234567"
	_ = os.WriteFile(filepath.Join(dotGit, "HEAD"), []byte("ref: refs/heads/main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dotGit, "refs", "heads", "main"), []byte(fakeSHA+"\n"), 0o644)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if sha := ReadRepoHeadSHA(dir); sha != fakeSHA {
			b.Fatalf("unexpected sha %q", sha)
		}
	}
}

func BenchmarkProbePhysicalPureGo(b *testing.B) {
	dir := b.TempDir()
	dotGit := filepath.Join(dir, ".git")
	_ = os.MkdirAll(filepath.Join(dotGit, "refs", "heads"), 0o755)
	const fakeSHA = "0123456789abcdef0123456789abcdef01234567"
	_ = os.WriteFile(filepath.Join(dotGit, "HEAD"), []byte("ref: refs/heads/main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(dotGit, "packed-refs"), []byte("# pack-refs with: peeled\n"+fakeSHA+" refs/heads/peer/packed-bench\n"), 0o644)
	missingWT := filepath.Join(b.TempDir(), "missing-wt")

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		p := ProbePhysical(dir, missingWT, "peer/packed-bench", false)
		if p.State != StateBranchOnly {
			b.Fatalf("unexpected state %+v", p)
		}
	}
}
