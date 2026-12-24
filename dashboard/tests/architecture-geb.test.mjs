import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(DASHBOARD_ROOT, "..");

const MAX_BUSINESS_FILE_LINES = 800;
const FIXED_PROTOCOL_MARKER =
  "[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md";

const SOURCE_EXTS = new Set([
  ".go",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".css",
  ".sh",
]);

const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "public",
  "coverage",
  "assets",
  ".worktrees",
  ".electron-builder-cache",
  ".electron-cache",
  ".npm-cache",
  ".smoke-user-data",
  ".smoke-tmp",
]);

const GEB_FORBIDDEN_WORDS = [
  "禁止",
  "不得",
  "严禁",
  "切记",
  "旧版",
  "废弃",
  "已删",
  "处理",
  "管理",
  "一些",
  "相关",
  "可能",
  "也许",
];

// Built via RegExp constructor so this test file never false-matches if scanned.
const BYPASS_PATTERNS = [
  new RegExp("@ts-" + "ignore\\b"),
  new RegExp("@ts-" + "nocheck\\b"),
  new RegExp("eslint-" + "disable\\b"),
  new RegExp("\\/\\/\\s*no" + "lint\\b"),
];

function toPosix(relPath) {
  return relPath.split(path.sep).join("/");
}

function isTestFile(fileName) {
  return (
    fileName.endsWith("_test.go") ||
    fileName.endsWith(".test.ts") ||
    fileName.endsWith(".test.tsx") ||
    fileName.endsWith(".test.mjs")
  );
}

function shouldSkipDir(relDirPosix, dirName) {
  if (SKIP_DIR_NAMES.has(dirName)) return true;
  const childRel = relDirPosix ? `${relDirPosix}/${dirName}` : dirName;
  if (
    childRel === "bin" ||
    childRel === "tests" ||
    childRel === "dashboard/tests" ||
    childRel === "dashboard/web/src/test"
  ) {
    return true;
  }
  return false;
}

async function collectRepoBusinessTree(repoRoot) {
  const businessFiles = [];
  const moduleDirs = new Set();

  async function walk(absDir, relDirPosix) {
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    let hasBusinessFile = false;
    let hasModuleChild = false;

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (shouldSkipDir(relDirPosix, entry.name)) continue;
        const childRel = relDirPosix
          ? `${relDirPosix}/${entry.name}`
          : entry.name;
        const childHasModule = await walk(
          path.join(absDir, entry.name),
          childRel,
        );
        if (childHasModule) hasModuleChild = true;
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name);
      if (!SOURCE_EXTS.has(ext) || isTestFile(entry.name)) continue;
      const relFile = relDirPosix
        ? `${relDirPosix}/${entry.name}`
        : entry.name;
      businessFiles.push(relFile);
      hasBusinessFile = true;
    }

    if (relDirPosix && (hasBusinessFile || hasModuleChild)) {
      moduleDirs.add(relDirPosix);
      return true;
    }
    return false;
  }

  await walk(repoRoot, "");
  return {
    businessFiles: businessFiles.sort(),
    moduleDirs: [...moduleDirs].sort(),
  };
}

function parseL2AgentsMd(text) {
  const lines = text.split(/\r?\n/);
  const result = {
    module: null,
    level: null,
    parent: null,
    submodules: new Map(),
    members: new Map(),
    hasProtocol: text.includes(FIXED_PROTOCOL_MARKER),
  };
  let section = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (line.startsWith("module:")) {
      result.module = line.slice("module:".length).trim();
      section = null;
    } else if (line.startsWith("level:")) {
      result.level = line.slice("level:".length).trim();
      section = null;
    } else if (line.startsWith("parent:")) {
      result.parent = line.slice("parent:".length).trim();
      section = null;
    } else if (line.trim() === "submodules:") {
      section = "submodules";
    } else if (line.trim() === "members:") {
      section = "members";
    } else if (line.startsWith("[PROTOCOL]:")) {
      section = null;
    } else if (line.startsWith("  ") && section) {
      const trimmed = line.trim();
      if (trimmed === "(none)") continue;
      const sep = trimmed.indexOf(":");
      if (sep > 0) {
        const key = trimmed.slice(0, sep).trim();
        const desc = trimmed.slice(sep + 1).trim();
        result[section].set(key, desc);
      }
    }
  }
  return result;
}

export async function auditRepositoryArchitecture(repoRoot) {
  const { businessFiles, moduleDirs } = await collectRepoBusinessTree(repoRoot);
  const oversized = [];
  const bypassHits = [];
  const l3Violations = [];
  const l2Violations = [];
  const l1Violations = [];
  const cycles = [];

  for (const relFile of businessFiles) {
    const content = await fs.readFile(path.join(repoRoot, relFile), "utf8");
    const lineCount =
      content.split(/\r?\n/).length - (content.endsWith("\n") ? 1 : 0);
    if (lineCount > MAX_BUSINESS_FILE_LINES) {
      oversized.push(
        `${relFile} (${lineCount} lines > ${MAX_BUSINESS_FILE_LINES})`,
      );
    }
    for (const pattern of BYPASS_PATTERNS) {
      if (pattern.test(content)) {
        bypassHits.push(`${relFile} matched ${pattern}`);
      }
    }

    const headLines = content.split(/\r?\n/).slice(0, 12);
    const headText = headLines.join("\n");
    for (const tag of [
      "[INPUT]:",
      "[OUTPUT]:",
      "[POS]:",
      FIXED_PROTOCOL_MARKER,
    ]) {
      if (!headText.includes(tag)) {
        l3Violations.push(`${relFile}: missing ${tag} in top 12 lines`);
      }
    }
    const contractLines = headLines.filter(
      (line) =>
        line.includes("[INPUT]:") ||
        line.includes("[OUTPUT]:") ||
        line.includes("[POS]:"),
    );
    for (const word of GEB_FORBIDDEN_WORDS) {
      if (contractLines.some((line) => line.includes(word))) {
        l3Violations.push(
          `${relFile}: L3 header contains forbidden word "${word}"`,
        );
      }
    }
  }

  // L2 audit
  const filesByDir = new Map();
  for (const relFile of businessFiles) {
    const dir = toPosix(path.dirname(relFile));
    if (!filesByDir.has(dir)) filesByDir.set(dir, []);
    filesByDir.get(dir).push(path.basename(relFile));
  }
  const moduleDirSet = new Set(moduleDirs);

  for (const modDir of moduleDirs) {
    const agentsPath = path.join(repoRoot, modDir, "AGENTS.md");
    let raw;
    try {
      raw = await fs.readFile(agentsPath, "utf8");
    } catch {
      l2Violations.push(`${modDir}/AGENTS.md: missing L2 map (FATAL-004)`);
      continue;
    }

    const parsed = parseL2AgentsMd(raw);
    if (parsed.module !== `${modDir}/`) {
      l2Violations.push(
        `${modDir}/AGENTS.md: expected module "${modDir}/", got "${parsed.module}"`,
      );
    }
    if (parsed.level !== "L2") {
      l2Violations.push(
        `${modDir}/AGENTS.md: expected level "L2", got "${parsed.level}"`,
      );
    }
    if (!parsed.hasProtocol) {
      l2Violations.push(`${modDir}/AGENTS.md: missing fixed [PROTOCOL] marker`);
    }
    if (!parsed.parent) {
      l2Violations.push(`${modDir}/AGENTS.md: missing parent link (SEVERE-004)`);
    } else {
      const resolvedParent = path.resolve(repoRoot, modDir, parsed.parent);
      try {
        await fs.access(resolvedParent);
      } catch {
        l2Violations.push(
          `${modDir}/AGENTS.md: broken parent link "${parsed.parent}" -> ${resolvedParent}`,
        );
      }
    }

    const expectedSourceFiles = filesByDir.get(modDir) || [];
    for (const srcFile of expectedSourceFiles) {
      if (!parsed.members.has(srcFile)) {
        l2Violations.push(
          `${modDir}/AGENTS.md: missing business file "${srcFile}" in members (SEVERE-002)`,
        );
      }
    }
    for (const [memberName, desc] of parsed.members.entries()) {
      const memberAbs = path.join(repoRoot, modDir, memberName);
      try {
        const st = await fs.stat(memberAbs);
        if (!st.isFile()) {
          l2Violations.push(
            `${modDir}/AGENTS.md: member "${memberName}" is not a file`,
          );
        }
      } catch {
        l2Violations.push(
          `${modDir}/AGENTS.md: ghost member "${memberName}" does not exist on disk (FATAL-003)`,
        );
      }
      if (!desc) {
        l2Violations.push(
          `${modDir}/AGENTS.md: member "${memberName}" has empty description`,
        );
      }
      for (const word of GEB_FORBIDDEN_WORDS) {
        if (desc.includes(word)) {
          l2Violations.push(
            `${modDir}/AGENTS.md: member "${memberName}" contains forbidden word "${word}"`,
          );
        }
      }
    }

    const directChildModules = moduleDirs
      .filter((candidate) => toPosix(path.dirname(candidate)) === modDir)
      .map((candidate) => `${path.basename(candidate)}/`);
    for (const sub of directChildModules) {
      if (!parsed.submodules.has(sub)) {
        l2Violations.push(
          `${modDir}/AGENTS.md: missing child module "${sub}" in submodules`,
        );
      }
    }
    for (const [subKey, desc] of parsed.submodules.entries()) {
      const cleanName = subKey.replace(/\/$/, "");
      const childRel = `${modDir}/${cleanName}`;
      if (!moduleDirSet.has(childRel)) {
        l2Violations.push(
          `${modDir}/AGENTS.md: ghost submodule "${subKey}" has no active L2 module`,
        );
      }
      for (const word of GEB_FORBIDDEN_WORDS) {
        if (desc.includes(word)) {
          l2Violations.push(
            `${modDir}/AGENTS.md: submodule "${subKey}" contains forbidden word "${word}"`,
          );
        }
      }
    }
  }

  // L1 audit
  try {
    const rootAgents = await fs.readFile(path.join(repoRoot, "AGENTS.md"), "utf8");
    const l1Index = rootAgents.indexOf("# 6. 全局地图 (geb_l1)");
    if (l1Index < 0) {
      l1Violations.push("root AGENTS.md missing # 6. 全局地图 (geb_l1)");
    } else {
      const l1Text = rootAgents.slice(l1Index);
      for (const required of [
        "project:",
        "stack:",
        "directory:",
        "config:",
        FIXED_PROTOCOL_MARKER,
      ]) {
        if (!l1Text.includes(required)) {
          l1Violations.push(`root L1 map missing ${required}`);
        }
      }
      for (const word of GEB_FORBIDDEN_WORDS) {
        if (l1Text.includes(word)) {
          l1Violations.push(`root L1 map contains forbidden word "${word}"`);
        }
      }
      for (const match of l1Text.matchAll(/^  ([A-Za-z0-9_./-]+\/?):/gm)) {
        const target = match[1].replace(/\/$/, "");
        try {
          await fs.access(path.join(repoRoot, target));
        } catch {
          l1Violations.push(`root L1 map references missing entry "${target}"`);
        }
      }
    }
  } catch {
    l1Violations.push("root AGENTS.md missing");
  }

  // JS/TS DAG cycle audit
  const jsTsFiles = businessFiles.filter((f) =>
    /\.(?:mjs|cjs|ts|tsx)$/.test(f),
  );
  const fileSet = new Set(jsTsFiles);
  const graph = new Map();
  const importRe =
    /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.[^"']+)["']/g;

  for (const relFile of jsTsFiles) {
    const content = await fs.readFile(path.join(repoRoot, relFile), "utf8");
    const baseDir = toPosix(path.dirname(relFile));
    const edges = [];
    for (const match of content.matchAll(importRe)) {
      const spec = match[1];
      const baseTarget = toPosix(path.posix.normalize(`${baseDir}/${spec}`));
      const candidates = [
        baseTarget,
        `${baseTarget}.ts`,
        `${baseTarget}.tsx`,
        `${baseTarget}.mjs`,
        `${baseTarget}.cjs`,
        `${baseTarget}/index.ts`,
        `${baseTarget}/index.tsx`,
      ];
      const resolved = candidates.find((cand) => fileSet.has(cand));
      if (resolved) edges.push(resolved);
    }
    graph.set(relFile, edges);
  }

  const state = new Map();
  const stack = [];
  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const nextState = state.get(next) || 0;
      if (nextState === 1) {
        const idx = stack.indexOf(next);
        cycles.push([...stack.slice(idx), next].join(" -> "));
      } else if (nextState === 0) {
        dfs(next);
      }
    }
    stack.pop();
    state.set(node, 2);
  }
  for (const node of jsTsFiles) {
    if (!state.get(node)) dfs(node);
  }

  return {
    businessFiles,
    moduleDirs,
    oversized,
    bypassHits,
    l3Violations,
    l2Violations,
    l1Violations,
    cycles,
  };
}

test("shackles: every non-test business source file is <= 800 lines and free of lint/type bypasses", async () => {
  const report = await auditRepositoryArchitecture(REPO_ROOT);
  assert.ok(
    report.businessFiles.length >= 120,
    `expected >= 120 business files, found ${report.businessFiles.length}`,
  );
  assert.deepEqual(
    report.oversized,
    [],
    `Files exceeding 800 lines:\n${report.oversized.join("\n")}`,
  );
  assert.deepEqual(
    report.bypassHits,
    [],
    `Prohibited lint/type bypasses:\n${report.bypassHits.join("\n")}`,
  );
});

test("geb L3: every non-test business source file carries a pure-truth L3 contract header", async () => {
  const report = await auditRepositoryArchitecture(REPO_ROOT);
  assert.deepEqual(
    report.l3Violations,
    [],
    `GEB L3 violations:\n${report.l3Violations.join("\n")}`,
  );
});

test("geb L2: every module directory maintains 1-to-1 member isomorphism, valid parent chain, and pure truth", async () => {
  const report = await auditRepositoryArchitecture(REPO_ROOT);
  assert.deepEqual(
    report.l2Violations,
    [],
    `GEB L2 violations:\n${report.l2Violations.join("\n")}`,
  );
});

test("geb L1 & DAG: root AGENTS.md has valid L1 global map and JS/TS modules have zero circular imports", async () => {
  const report = await auditRepositoryArchitecture(REPO_ROOT);
  assert.deepEqual(
    report.l1Violations,
    [],
    `GEB L1 violations:\n${report.l1Violations.join("\n")}`,
  );
  assert.deepEqual(
    report.cycles,
    [],
    `Circular module dependencies detected:\n${report.cycles.join("\n")}`,
  );
});

async function makeCleanMiniRepo(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "peer-geb-probe-"));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(dir, "src"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "package.json"),
    '{"name":"mini"}\n',
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "AGENTS.md"),
    [
      "# 6. 全局地图 (geb_l1)",
      "project: mini - 探针基准工程",
      "stack: Node.js >=20",
      "directory:",
      "  src/: 核心逻辑模块",
      "config:",
      "  package.json: 包配置",
      FIXED_PROTOCOL_MARKER,
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "src", "AGENTS.md"),
    [
      "module: src/",
      "level: L2",
      "parent: ../AGENTS.md",
      "members:",
      "  a.ts: 入口纯函数模块",
      FIXED_PROTOCOL_MARKER,
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "src", "a.ts"),
    [
      "// [INPUT]: 无外部依赖",
      "// [OUTPUT]: 导出 add 加法纯函数",
      "// [POS]: src 的算术核心模块",
      `// ${FIXED_PROTOCOL_MARKER}`,
      "export const add = (x: number, y: number) => x + y;",
      "",
    ].join("\n"),
    "utf8",
  );
  return dir;
}

test("negative probe: rejects >800 line business files and lint/type bypass comments", async (t) => {
  const dir = await makeCleanMiniRepo(t);
  const baseline = await auditRepositoryArchitecture(dir);
  assert.deepEqual(baseline.oversized, []);
  assert.deepEqual(baseline.bypassHits, []);

  const bypassToken = "@" + "ts-ignore";
  const body = Array.from({ length: 805 }, (_, i) => `export const v${i} = ${i};`).join("\n");
  await fs.writeFile(
    path.join(dir, "src", "a.ts"),
    [
      "// [INPUT]: 无外部依赖",
      "// [OUTPUT]: 导出常量集",
      "// [POS]: src 的常量模块",
      `// ${FIXED_PROTOCOL_MARKER}`,
      `// ${bypassToken}`,
      body,
      "",
    ].join("\n"),
    "utf8",
  );

  const mutated = await auditRepositoryArchitecture(dir);
  assert.equal(mutated.oversized.length, 1);
  assert.match(mutated.oversized[0], /src\/a\.ts \(810 lines > 800\)/);
  assert.equal(mutated.bypassHits.length, 1);
  assert.match(mutated.bypassHits[0], /src\/a\.ts/);
});

test("negative probe: catches missing L3 tags and forbidden history/constraint/vague words across L1/L2/L3", async (t) => {
  const dir = await makeCleanMiniRepo(t);

  // Inject forbidden word "管理" in L3 and omit [POS]:
  await fs.writeFile(
    path.join(dir, "src", "a.ts"),
    [
      "// [INPUT]: 无外部依赖",
      "// [OUTPUT]: 负责管理用户状态",
      `// ${FIXED_PROTOCOL_MARKER}`,
      "export const x = 1;",
      "",
    ].join("\n"),
    "utf8",
  );
  // Inject forbidden word "禁止" in L2
  await fs.writeFile(
    path.join(dir, "src", "AGENTS.md"),
    [
      "module: src/",
      "level: L2",
      "parent: ../AGENTS.md",
      "members:",
      "  a.ts: 入口模块，禁止直接写库",
      FIXED_PROTOCOL_MARKER,
      "",
    ].join("\n"),
    "utf8",
  );
  // Inject forbidden word "旧版" in L1
  await fs.writeFile(
    path.join(dir, "AGENTS.md"),
    [
      "# 6. 全局地图 (geb_l1)",
      "project: mini - 含旧版兼容层",
      "stack: Node.js >=20",
      "directory:",
      "  src/: 核心逻辑",
      "config:",
      "  package.json: 包清单",
      FIXED_PROTOCOL_MARKER,
      "",
    ].join("\n"),
    "utf8",
  );

  const report = await auditRepositoryArchitecture(dir);
  assert.ok(report.l3Violations.some((v) => v.includes("missing [POS]:")));
  assert.ok(report.l3Violations.some((v) => v.includes('forbidden word "管理"')));
  assert.ok(report.l2Violations.some((v) => v.includes('forbidden word "禁止"')));
  assert.ok(report.l1Violations.some((v) => v.includes('forbidden word "旧版"')));
});

test("negative probe: catches FATAL-003 ghost member, SEVERE-002 unlisted file, FATAL-004 missing L2, and SEVERE-004 broken parent", async (t) => {
  const dir = await makeCleanMiniRepo(t);

  // Add unlisted file b.ts + sub-module without AGENTS.md + ghost c.ts + broken parent link
  await fs.writeFile(
    path.join(dir, "src", "b.ts"),
    [
      "// [INPUT]: 无外部依赖",
      "// [OUTPUT]: 导出 b",
      "// [POS]: src 的辅助模块",
      `// ${FIXED_PROTOCOL_MARKER}`,
      "export const b = 2;",
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.mkdir(path.join(dir, "src", "orphan"), { recursive: true });
  await fs.writeFile(
    path.join(dir, "src", "orphan", "x.ts"),
    [
      "// [INPUT]: 无外部依赖",
      "// [OUTPUT]: 导出 x",
      "// [POS]: orphan 的核心模块",
      `// ${FIXED_PROTOCOL_MARKER}`,
      "export const x = 3;",
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "src", "AGENTS.md"),
    [
      "module: src/",
      "level: L2",
      "parent: ../NON_EXISTENT_AGENTS.md",
      "members:",
      "  a.ts: 入口纯函数模块",
      "  ghost.ts: 幽灵成员条目",
      FIXED_PROTOCOL_MARKER,
      "",
    ].join("\n"),
    "utf8",
  );

  const report = await auditRepositoryArchitecture(dir);
  assert.ok(report.l2Violations.some((v) => v.includes('ghost member "ghost.ts"')));
  assert.ok(report.l2Violations.some((v) => v.includes('missing business file "b.ts"')));
  assert.ok(report.l2Violations.some((v) => v.includes("src/orphan/AGENTS.md: missing L2 map")));
  assert.ok(report.l2Violations.some((v) => v.includes("broken parent link")));
});

test("negative probe: detects multi-hop circular JS/TS relative imports", async (t) => {
  const dir = await makeCleanMiniRepo(t);
  const hdr = (name, dep) =>
    [
      `// [INPUT]: 依赖 ./${dep}`,
      `// [OUTPUT]: 导出 ${name}`,
      `// [POS]: src 的节点 ${name}`,
      `// ${FIXED_PROTOCOL_MARKER}`,
    ].join("\n");

  await fs.writeFile(
    path.join(dir, "src", "a.ts"),
    `${hdr("a", "b")}\nimport { b } from "./b";\nexport const a = () => b();\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "src", "b.ts"),
    `${hdr("b", "c")}\nimport { c } from "./c";\nexport const b = () => c();\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "src", "c.ts"),
    `${hdr("c", "a")}\nimport { a } from "./a";\nexport const c = () => a();\n`,
    "utf8",
  );
  await fs.writeFile(
    path.join(dir, "src", "AGENTS.md"),
    [
      "module: src/",
      "level: L2",
      "parent: ../AGENTS.md",
      "members:",
      "  a.ts: 节点 a",
      "  b.ts: 节点 b",
      "  c.ts: 节点 c",
      FIXED_PROTOCOL_MARKER,
      "",
    ].join("\n"),
    "utf8",
  );

  const report = await auditRepositoryArchitecture(dir);
  assert.equal(report.cycles.length, 1);
  assert.match(report.cycles[0], /src\/a\.ts -> src\/b\.ts -> src\/c\.ts -> src\/a\.ts/);
});
