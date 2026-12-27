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

const LOOSE_SHA = "0123456789abcdef0123456789abcdef01234567";

async function writeLooseRef(repo, branch, sha = LOOSE_SHA) {
  const refPath = path.join(repo, ".git", "refs", "heads", ...branch.split("/"));
  await fs.mkdir(path.dirname(refPath), { recursive: true });
  await fs.writeFile(refPath, `${sha}\n`);
}

async function makePureRepo(t, { branches = [] } = {}) {
  const repo = await tempDir(t, "peer-pure-git-");
  const gitDir = path.join(repo, ".git");
  await fs.mkdir(path.join(gitDir, "refs", "heads"), { recursive: true });
  await fs.writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  for (const branch of branches) {
    await writeLooseRef(repo, branch);
  }
  return repo;
}

test("worktree prober reads loose and nested slash branches from pure .git metadata without spawning git", async (t) => {
  const repo = await makePureRepo(t, {
    branches: ["main", "peer/feat/sub"],
  });
  const nestedDir = path.join(repo, "src", "deep");
  await fs.mkdir(nestedDir, { recursive: true });
  const missingPath = path.join(repo, "missing-worktree");
  const originalPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const prober = createWorktreeProber();
    assert.deepEqual(
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/feat/sub",
        worktreeRepo: repo,
      }),
      { state: "branch-only", pathExists: false, branchExists: true },
    );
    assert.equal(
      (
        await prober.probe({
          worktreePath: missingPath,
          worktreeBranch: "main",
          worktreeRepo: nestedDir,
        })
      ).state,
      "branch-only",
    );
    assert.equal(
      (
        await prober.probe({
          worktreePath: missingPath,
          worktreeBranch: "peer/feat",
          worktreeRepo: repo,
        })
      ).state,
      "orphaned",
    );
    assert.equal(
      (
        await prober.probe({
          worktreePath: missingPath,
          worktreeBranch: "../../main",
          worktreeRepo: repo,
        })
      ).state,
      "orphaned",
    );
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("worktree prober reads packed-refs after git pack-refs --all and ignores peeled tag lines", async (t) => {
  const repo = await makeRepo(t);
  git(repo, ["branch", "peer/packed"]);
  git(repo, ["branch", "peer/feat/sub"]);
  git(repo, ["tag", "-a", "v1", "-m", "annotated"]);
  git(repo, ["pack-refs", "--all"]);

  const packed = await fs.readFile(path.join(repo, ".git", "packed-refs"), "utf8");
  assert.match(packed, /^# pack-refs/m);
  assert.match(packed, / refs\/heads\/peer\/packed$/m);
  assert.match(packed, / refs\/heads\/peer\/feat\/sub$/m);
  assert.match(packed, / refs\/tags\/v1$/m);
  assert.match(packed, /^\^[0-9a-f]{40}$/m);
  await assert.rejects(
    fs.access(path.join(repo, ".git", "refs", "heads", "peer", "packed")),
  );

  const missingPath = path.join(repo, "missing-worktree");
  const prober = createWorktreeProber();
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/packed",
        worktreeRepo: repo,
      })
    ).state,
    "branch-only",
  );
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/feat/sub",
        worktreeRepo: repo,
      })
    ).state,
    "branch-only",
  );
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "v1",
        worktreeRepo: repo,
      })
    ).state,
    "orphaned",
  );
});

test("worktree prober resolves linked worktree .git file via gitdir and commondir", async (t) => {
  const repo = await makeRepo(t);
  git(repo, ["branch", "peer/main-only"]);
  const linkedParent = await tempDir(t, "peer-linked-parent-");
  const linkedWT = path.join(linkedParent, "linked-wt");
  git(repo, ["worktree", "add", "-b", "peer/linked", linkedWT]);
  assert.equal((await fs.stat(path.join(linkedWT, ".git"))).isFile(), true);
  git(repo, ["pack-refs", "--all"]);

  const missingPath = path.join(linkedWT, "missing-worktree");
  const prober = createWorktreeProber();
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/linked",
        worktreeRepo: linkedWT,
      })
    ).state,
    "branch-only",
  );
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/main-only",
        worktreeRepo: linkedWT,
      })
    ).state,
    "branch-only",
  );
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/absent",
        worktreeRepo: linkedWT,
      })
    ).state,
    "orphaned",
  );
});

test("worktree prober follows relative gitdir/commondir links and returns unknown for traversal or non-git directories", async (t) => {
  const root = await tempDir(t, "peer-pure-linked-");
  const mainRepo = path.join(root, "main");
  const mainGit = path.join(mainRepo, ".git");
  await fs.mkdir(path.join(mainGit, "refs", "heads", "peer"), { recursive: true });
  await fs.writeFile(path.join(mainGit, "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(path.join(mainGit, "refs", "heads", "main"), `${LOOSE_SHA}\n`);
  await fs.writeFile(
    path.join(mainGit, "refs", "heads", "peer", "from-common"),
    `${LOOSE_SHA}\n`,
  );
  const worktreeGitDir = path.join(mainGit, "worktrees", "linked");
  await fs.mkdir(worktreeGitDir, { recursive: true });
  await fs.writeFile(
    path.join(worktreeGitDir, "HEAD"),
    "ref: refs/heads/peer/linked\n",
  );
  await fs.writeFile(path.join(worktreeGitDir, "commondir"), "../..\n");
  const linkedWT = path.join(root, "linked");
  await fs.mkdir(linkedWT, { recursive: true });
  await fs.writeFile(
    path.join(linkedWT, ".git"),
    "gitdir: ../main/.git/worktrees/linked\n",
  );

  const missingPath = path.join(linkedWT, "missing-worktree");
  const prober = createWorktreeProber();
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "peer/from-common",
        worktreeRepo: linkedWT,
      })
    ).state,
    "branch-only",
  );
  assert.equal(
    (
      await prober.probe({
        worktreePath: missingPath,
        worktreeBranch: "main",
        worktreeRepo: linkedWT,
      })
    ).state,
    "branch-only",
  );

  const outside = path.join(root, "outside");
  await fs.mkdir(path.join(outside, "refs", "heads", "peer"), { recursive: true });
  await fs.writeFile(
    path.join(outside, "refs", "heads", "peer", "leak"),
    `${LOOSE_SHA}\n`,
  );
  const evilRepo = path.join(root, "evil");
  await fs.mkdir(evilRepo, { recursive: true });
  await fs.writeFile(path.join(evilRepo, ".git"), "gitdir: ../outside\n");
  assert.deepEqual(
    await prober.probe({
      worktreePath: path.join(evilRepo, "missing"),
      worktreeBranch: "peer/leak",
      worktreeRepo: evilRepo,
    }),
    { state: "unknown", pathExists: false, branchExists: null },
  );

  const evilCommon = path.join(root, "evil-common");
  const evilGit = path.join(evilCommon, ".git");
  await fs.mkdir(path.join(evilGit, "refs", "heads"), { recursive: true });
  await fs.writeFile(path.join(evilGit, "HEAD"), "ref: refs/heads/main\n");
  await fs.writeFile(path.join(evilGit, "refs", "heads", "main"), `${LOOSE_SHA}\n`);
  await fs.writeFile(path.join(evilGit, "commondir"), "../../outside\n");
  assert.equal(
    (
      await prober.probe({
        worktreePath: path.join(evilCommon, "missing"),
        worktreeBranch: "main",
        worktreeRepo: evilCommon,
      })
    ).state,
    "unknown",
  );

  const plain = path.join(root, "plain");
  await fs.mkdir(plain, { recursive: true });
  assert.deepEqual(
    await prober.probe({
      worktreePath: path.join(plain, "missing"),
      worktreeBranch: "main",
      worktreeRepo: plain,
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
