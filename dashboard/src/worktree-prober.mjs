// [INPUT]: 依赖 node:fs/promises 的目录 stat 与 node:child_process execFile 批量读取仓库 refs
// [OUTPUT]: 导出 createWorktreeProber，按 TTL 与 repo 级缓存探测 worktree 路径与 Git 分支物理状态
// [POS]: dashboard/src 的 worktree 物理真源探针，供 topic-collector 判定 pending/branch-only/orphaned/unknown
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function defaultListHeads(repo) {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repo, "show-ref", "--heads"],
      { timeout: 2000 },
    );
    return parseHeadRefs(stdout);
  } catch (error) {
    if (Number(error?.code) === 1) {
      return parseHeadRefs(error.stdout || "");
    }
    return null;
  }
}

function parseHeadRefs(stdout) {
  const refs = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && parts[1].startsWith("refs/heads/")) {
      refs.add(parts[1]);
    }
  }
  return refs;
}

async function isDirectory(target) {
  if (!target) return false;
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export function createWorktreeProber({
  ttlMs = 5000,
  nowMs = () => Date.now(),
  listHeads = defaultListHeads,
} = {}) {
  const repoCache = new Map();

  async function cachedHeads(repo) {
    const now = Number(nowMs()) || 0;
    const cached = repoCache.get(repo);
    if (cached && now < cached.expiresAt) return cached.refs;
    const refs = await listHeads(repo);
    repoCache.set(repo, { expiresAt: now + ttlMs, refs });
    return refs;
  }

  return {
    async probe({ worktreePath = null, worktreeBranch = null, worktreeRepo = null } = {}) {
      const targetPath = worktreePath || null;
      const branch = worktreeBranch || null;
      const repo = worktreeRepo || null;
      if (!targetPath && !branch) return { state: null };
      if (await isDirectory(targetPath)) {
        return { state: "pending", pathExists: true, branchExists: null };
      }
      if (!repo) {
        return { state: "unknown", pathExists: false, branchExists: null };
      }
      const refs = await cachedHeads(repo);
      if (!(refs instanceof Set)) {
        return { state: "unknown", pathExists: false, branchExists: null };
      }
      if (!branch) {
        return { state: "unknown", pathExists: false, branchExists: null };
      }
      if (refs.has(`refs/heads/${branch}`)) {
        return { state: "branch-only", pathExists: false, branchExists: true };
      }
      return { state: "orphaned", pathExists: false, branchExists: false };
    },

    invalidate() {
      repoCache.clear();
    },
  };
}
