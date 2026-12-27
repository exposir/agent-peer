// [INPUT]: 依赖 node:fs/promises 与 node:path 的纯文件读取，解析 .git 目录/文件、gitdir、commondir、松散 refs/heads 与 packed-refs
// [OUTPUT]: 导出 createWorktreeProber，按 TTL 与 repo 级缓存探测 worktree 路径与 Git 分支物理状态
// [POS]: dashboard/src 的 worktree 物理真源零子进程探针，供 topic-collector 判定 pending/branch-only/orphaned/unknown
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import path from "node:path";

const MAX_GIT_DIR_DEPTH = 24;
const MAX_REF_DEPTH = 16;
const MAX_SYMREF_HOPS = 5;
const HEX_SHA_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const INVALID_REF_CHARS_RE = /[\x00-\x20\x7f~^:?*\[\\]/;

function isHexSha(value) {
  return HEX_SHA_RE.test(String(value || "").trim());
}

function hasDotDotSegment(value) {
  return String(value)
    .split(/[\\/]+/)
    .some((segment) => segment === "..");
}

function isSafeRefName(ref) {
  const value = String(ref || "").trim();
  if (!value || value.startsWith("/") || value.endsWith(".")) return false;
  if (value === "@" || value.includes("@{") || INVALID_REF_CHARS_RE.test(value)) {
    return false;
  }
  return value
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith(".") &&
        !segment.endsWith(".lock"),
    );
}

function resolveGitLink(baseDir, raw) {
  const value = String(raw || "").trim();
  if (!value || /[\0\r\n]/.test(value)) return null;
  if (path.isAbsolute(value) && hasDotDotSegment(value)) return null;
  const resolved = path.isAbsolute(value)
    ? path.resolve(value)
    : path.resolve(baseDir, value);
  if (resolved === path.parse(resolved).root) return null;
  return resolved;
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

async function isFile(target) {
  try {
    const stat = await fs.stat(target);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function resolveCommonDir(gitDir) {
  let raw;
  try {
    raw = await fs.readFile(path.join(gitDir, "commondir"), "utf8");
  } catch {
    return gitDir;
  }
  if (!String(raw || "").trim()) return gitDir;
  const commonDir = resolveGitLink(gitDir, raw);
  if (!commonDir) return null;
  return (await isDirectory(commonDir)) ? commonDir : null;
}

async function resolveGitDirs(dir) {
  if (typeof dir !== "string" || !dir.trim()) return null;
  let current = path.resolve(dir.trim());
  if (!(await isDirectory(current))) return null;
  for (let depth = 0; depth < MAX_GIT_DIR_DEPTH; depth += 1) {
    const dotGit = path.join(current, ".git");
    let dotStat = null;
    try {
      dotStat = await fs.stat(dotGit);
    } catch {
      dotStat = null;
    }
    let gitDir = null;
    if (dotStat?.isDirectory()) {
      gitDir = dotGit;
    } else if (dotStat?.isFile()) {
      let content = "";
      try {
        content = await fs.readFile(dotGit, "utf8");
      } catch {
        content = "";
      }
      const line = content.trim();
      if (line.startsWith("gitdir:")) {
        gitDir = resolveGitLink(current, line.slice("gitdir:".length));
      }
    }
    if (gitDir) {
      const commonDir = await resolveCommonDir(gitDir);
      if (
        commonDir &&
        (await isFile(path.join(gitDir, "HEAD"))) &&
        (await isFile(path.join(commonDir, "HEAD")))
      ) {
        return { gitDir, commonDir };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

async function readPackedRefs(commonDir) {
  let content;
  try {
    content = await fs.readFile(path.join(commonDir, "packed-refs"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return new Map();
    return null;
  }
  const refs = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const [sha, ref] = line.split(/\s+/, 2);
    if (!isHexSha(sha) || !isSafeRefName(ref)) continue;
    if (!refs.has(ref)) refs.set(ref, sha.toLowerCase());
  }
  return refs;
}

async function readRefSha(commonDir, ref, packedRefs) {
  let currentRef = String(ref || "").trim();
  for (let hop = 0; hop < MAX_SYMREF_HOPS && currentRef; hop += 1) {
    if (isHexSha(currentRef)) return currentRef.toLowerCase();
    if (!isSafeRefName(currentRef)) return null;
    try {
      const value = (
        await fs.readFile(
          path.join(commonDir, ...currentRef.split("/")),
          "utf8",
        )
      ).trim();
      if (value.startsWith("ref:")) {
        currentRef = value.slice("ref:".length).trim();
        continue;
      }
      if (isHexSha(value)) return value.toLowerCase();
    } catch {
      // Loose ref missing: packed-refs may still carry this ref.
    }
    const packedSha = packedRefs.get(currentRef);
    if (packedSha) return packedSha;
    break;
  }
  return null;
}

async function collectLooseHeads(refsDir, refPrefix, out, depth) {
  if (depth > MAX_REF_DEPTH) return true;
  let entries;
  try {
    entries = await fs.readdir(refsDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return true;
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (!entry.name || entry.name === "." || entry.name === "..") continue;
    const refName = `${refPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      const ok = await collectLooseHeads(
        path.join(refsDir, entry.name),
        refName,
        out,
        depth + 1,
      );
      if (!ok) return false;
    } else if (entry.isFile() && isSafeRefName(refName)) {
      out.add(refName);
    }
  }
  return true;
}

async function listLooseHeadRefs(commonDir) {
  const refsDir = path.join(commonDir, "refs", "heads");
  try {
    const stat = await fs.lstat(refsDir);
    if (!stat.isDirectory()) return new Set();
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return new Set();
    }
    return null;
  }
  const names = new Set();
  const ok = await collectLooseHeads(refsDir, "refs/heads", names, 0);
  return ok ? names : null;
}

async function listHeadsFromDisk(repo) {
  const dirs = await resolveGitDirs(repo);
  if (!dirs) return null;
  const packedRefs = await readPackedRefs(dirs.commonDir);
  if (!packedRefs) return null;
  const looseNames = await listLooseHeadRefs(dirs.commonDir);
  if (!looseNames) return null;
  const heads = new Set();
  for (const refName of looseNames) {
    if (await readRefSha(dirs.commonDir, refName, packedRefs)) {
      heads.add(refName);
    }
  }
  for (const refName of packedRefs.keys()) {
    if (refName.startsWith("refs/heads/")) heads.add(refName);
  }
  return heads;
}

async function defaultListHeads(repo) {
  try {
    return await listHeadsFromDisk(repo);
  } catch {
    return null;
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
      const branchRef = `refs/heads/${branch}`;
      if (isSafeRefName(branchRef) && refs.has(branchRef)) {
        return { state: "branch-only", pathExists: false, branchExists: true };
      }
      return { state: "orphaned", pathExists: false, branchExists: false };
    },

    invalidate() {
      repoCache.clear();
    },
  };
}
