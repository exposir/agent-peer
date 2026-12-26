import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readBoardSummaryFast } from "../src/board-reader.mjs";
import { createWorktreeProber } from "../src/worktree-prober.mjs";

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function makeRepo(t) {
  const repo = await tempDir(t, "peer-worktree-probe-repo-");
  git(repo, ["init", "-b", "main"]);
  await fs.writeFile(path.join(repo, "README.md"), "base\n");
  git(repo, ["add", "."]);
  git(repo, [
    "-c",
    "user.name=peer-test",
    "-c",
    "user.email=peer-test@example.com",
    "commit",
    "-m",
    "init",
  ]);
  return repo;
}

async function writeBoard(dir, { posts = [], tasks = null }) {
  await fs.mkdir(dir, { recursive: true });
  const lines = posts.map((post, index) =>
    JSON.stringify({ seq: index + 1, ...post }),
  );
  await fs.writeFile(path.join(dir, "board.jsonl"), `${lines.join("\n")}\n`);
  const names = new Set(["board.jsonl"]);
  if (tasks) {
    await fs.writeFile(path.join(dir, "tasks.json"), JSON.stringify({ tasks }));
    names.add("tasks.json");
  }
  return names;
}

test("worktree prober returns pending without spawning git when the worktree path exists", async (t) => {
  const worktreePath = await tempDir(t, "peer-worktree-exists-");
  let calls = 0;
  const prober = createWorktreeProber({
    listHeads: async () => {
      calls += 1;
      return new Set();
    },
  });
  const result = await prober.probe({
    worktreePath,
    worktreeBranch: "peer/t1",
    worktreeRepo: "/does/not/matter",
  });
  assert.deepEqual(result, {
    state: "pending",
    pathExists: true,
    branchExists: null,
  });
  assert.equal(calls, 0);
  assert.deepEqual(await prober.probe({}), { state: null });
});

test("worktree prober classifies branch-only, orphaned, unknown and respects TTL/invalidate", async (t) => {
  const repo = await makeRepo(t);
  const missingPath = path.join(repo, "does-not-exist");
  git(repo, ["branch", "peer/t1"]);
  let now = 1000;
  const prober = createWorktreeProber({
    ttlMs: 5000,
    nowMs: () => now,
  });

  const branchOnly = await prober.probe({
    worktreePath: missingPath,
    worktreeBranch: "peer/t1",
    worktreeRepo: repo,
  });
  assert.deepEqual(branchOnly, {
    state: "branch-only",
    pathExists: false,
    branchExists: true,
  });

  git(repo, ["branch", "-D", "peer/t1"]);
  const cached = await prober.probe({
    worktreePath: missingPath,
    worktreeBranch: "peer/t1",
    worktreeRepo: repo,
  });
  assert.equal(cached.state, "branch-only");

  now += 5001;
  const orphaned = await prober.probe({
    worktreePath: missingPath,
    worktreeBranch: "peer/t1",
    worktreeRepo: repo,
  });
  assert.deepEqual(orphaned, {
    state: "orphaned",
    pathExists: false,
    branchExists: false,
  });

  git(repo, ["branch", "peer/t1"]);
  prober.invalidate();
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/t1",
        worktreeRepo: repo,
      })
    ).state,
    "branch-only",
  );
  git(repo, ["branch", "-D", "peer/t1"]);
  prober.invalidate();
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/t1",
        worktreeRepo: repo,
      })
    ).state,
    "orphaned",
  );
  assert.deepEqual(
    await prober.probe({
      worktreePath: missingPath,
      worktreeBranch: "peer/t1",
      worktreeRepo: null,
    }),
    { state: "unknown", pathExists: false, branchExists: null },
  );
  assert.deepEqual(
    await prober.probe({
      worktreePath: missingPath,
      worktreeBranch: "peer/t1",
      worktreeRepo: path.join(repo, "missing-repo"),
    }),
    { state: "unknown", pathExists: false, branchExists: null },
  );
});

test("readBoardSummaryFast reports convergeState tri-state while preserving converged boolean", async (t) => {
  const root = await tempDir(t, "peer-board-tri-state-");

  const noneDir = path.join(root, "none");
  const noneNames = await writeBoard(noneDir, {
    posts: [{ kind: "post", text: "hello" }],
  });
  const none = await readBoardSummaryFast(noneDir, noneNames);
  assert.deepEqual(none, {
    posts: 1,
    tasksTotal: 0,
    tasksDone: 0,
    converged: false,
    convergeState: "none",
    tasks: [],
    peerLinks: [],
  });

  const pendingDir = path.join(root, "pending");
  const pendingNames = await writeBoard(pendingDir, {
    posts: [{ kind: "post", text: "working" }],
    tasks: [{ id: 1, status: "open" }],
  });
  const pending = await readBoardSummaryFast(pendingDir, pendingNames);
  assert.equal(pending.converged, false);
  assert.equal(pending.convergeState, "pending");

  const doneDir = path.join(root, "done");
  const doneNames = await writeBoard(doneDir, {
    tasks: [{ id: 1, status: "done" }, { id: 2, status: "proved" }],
  });
  const done = await readBoardSummaryFast(doneDir, doneNames);
  assert.equal(done.converged, true);
  assert.equal(done.convergeState, "converged");

  const convergeDir = path.join(root, "converge");
  const convergeNames = await writeBoard(convergeDir, {
    posts: [{ kind: "converge", text: "done" }],
  });
  const converge = await readBoardSummaryFast(convergeDir, convergeNames);
  assert.equal(converge.converged, true);
  assert.equal(converge.convergeState, "converged");
});
