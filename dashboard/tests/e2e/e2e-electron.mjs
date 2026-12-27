import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";

import { createServer } from "../../src/server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../../public");

// Prevent Electron's default quit-on-window-close from swallowing errors during finally cleanup
app.on("window-all-closed", (event) => event.preventDefault());

const WIDTHS = [
  [1024, 700],
  [1280, 800],
  [1440, 900],
  [1680, 1000],
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function writeFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function createFixturePeerHome() {
  const peerHome = await fs.mkdtemp(path.join(os.tmpdir(), "peer-e2e-"));
  const livePid = process.pid;

  const mkRunningLock = async (topic, agent, cwd, logFile = "001-claude.log") => {
    const lockDir = path.join(peerHome, "topics", topic, "lock");
    await writeFile(
      path.join(lockDir, "info"),
      `agent=${agent}\ncwd=${cwd}\ntimeout=1800\nuses=\noutput_mode=stream\n`,
    );
    await writeFile(path.join(lockDir, "pid"), `${livePid}\n`);
    await writeFile(
      path.join(lockDir, "owner"),
      `pid=${livePid}\ncreated=${Math.floor(Date.now() / 1000)}\n`,
    );
    await writeFile(
      path.join(lockDir, "phase"),
      `phase=running\nraw_file=${logFile}\nupdated=${Math.floor(Date.now() / 1000)}\n`,
    );
  };

  // 1) Real fork anchor + 2 running children + board.jsonl + plan.md
  const forkRoot = "fork-20261224-165757";
  await writeFile(
    path.join(peerHome, "topics", forkRoot, "meta"),
    `agent=claude\nsession=anchor\ncwd=/tmp/repos/news\ncreated=2026-12-24 16:57:57 CST\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", forkRoot, "branches"),
    `${forkRoot}.b1-world\n${forkRoot}.b2-tech\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", forkRoot, "board.jsonl"),
    `${JSON.stringify({ seq: 1, time: "2026-12-24 16:58:00 CST", from: "agy", topic: forkRoot, kind: "fork", text: "拆解两路资讯调研" })}\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", forkRoot, "plan.md"),
    [
      "# 资讯调研执行计划",
      "",
      "| 节点 | 任务 | agent | 依赖 | 读写 | 状态 |",
      "|---|---|---|---|---|---|",
      "| b1-world | 国际政经采集 | claude | - | ro | running |",
      "| b2-tech | 科技前沿采集 | claude | - | ro | running |",
      "",
      "## 决策",
      "- 两路独立并行采集后在主黑板交叉去重",
    ].join("\n"),
  );
  await writeFile(
    path.join(peerHome, "topics", forkRoot, "transcript.md"),
    `## 2026-12-24 16:57:57 CST · agy → fork\n\n> [并行分支] 自动新建主锚点 ${forkRoot}\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", forkRoot, "state.json"),
    JSON.stringify({ topic: forkRoot, agent: "claude", cwd: "/tmp/repos/news", status: "waiting", goal: "主锚点：并行资讯调研" }),
  );
  for (const [idx, suffix, title] of [
    [1, "b1-world", "国际新闻采集"],
    [2, "b2-tech", "科技新闻采集"],
  ]) {
    const name = `${forkRoot}.${suffix}`;
    await writeFile(path.join(peerHome, "topics", name, "parent"), `${forkRoot}\n`);
    await writeFile(path.join(peerHome, "topics", name, "task"), `${title}\n`);
    await writeFile(
      path.join(peerHome, "topics", name, "state.json"),
      JSON.stringify({ topic: name, agent: "claude", parent: forkRoot, cwd: "/tmp/repos/news", status: "running", goal: title }),
    );
    await writeFile(
      path.join(peerHome, "topics", name, "raw", "001-claude.log"),
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `running ${title}` }] } })}\n`,
    );
    await writeFile(
      path.join(peerHome, "topics", name, "transcript.md"),
      `## 2026-12-24 16:58:0${idx} CST · agy → claude\n\n> ${title}\n`,
    );
    await mkRunningLock(name, "claude", "/tmp/repos/news");
  }

  // 2) 3 concurrent standalone `peer new` topics in same host scope agy-10de8786 (no meta on Turn-1 running!)
  const agyTopics = [
    ["claude-20261224-171258", "逆向核心运行时模块"],
    ["claude-20261224-171259", "逆向搭建器与规则引擎"],
    ["claude-20261224-171301", "逆向远程 AI 编排仓"],
  ];
  for (const [name, goal] of agyTopics) {
    await writeFile(
      path.join(peerHome, "topics", name, "state.json"),
      JSON.stringify({ topic: name, agent: "claude", cwd: "/tmp/repos/meego-all", status: "running", goal }),
    );
    await writeFile(
      path.join(peerHome, "topics", name, "raw", "001-claude.log"),
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `working on ${goal}` }] } })}\n`,
    );
    await writeFile(
      path.join(peerHome, "topics", name, "transcript.md"),
      `## 2026-12-24 17:13:00 CST · agy → claude\n\n> ${goal}\n`,
    );
    await mkRunningLock(name, "claude", "/tmp/repos/meego-all");
  }
  await writeFile(
    path.join(peerHome, "current", "agy-10de8786-ec8b", ".topics"),
    `${agyTopics.map(([n]) => n).join("\n")}\n`,
  );
  await writeFile(
    path.join(peerHome, "current", "agy-10de8786-ec8b", "claude"),
    `${agyTopics[2][0]}\n`,
  );

  // 3) 2 Ensemble workers sharing /Users/expo/.ensemble/worktrees/run_9ccf15a3
  for (const [name, goal] of [
    ["ens-run_aaa111", "采集系统可升级工具链"],
    ["ens-run_bbb222", "对抗核验升级建议"],
  ]) {
    await writeFile(
      path.join(peerHome, "topics", name, "meta"),
      `agent=claude\nsession=s-${name}\ncwd=/Users/expo/.ensemble/worktrees/run_9ccf15a3\ncreated=2026-12-24 17:15:00 CST\n`,
    );
    await writeFile(
      path.join(peerHome, "topics", name, "state.json"),
      JSON.stringify({ topic: name, agent: "claude", cwd: "/Users/expo/.ensemble/worktrees/run_9ccf15a3", status: "running", goal }),
    );
    await writeFile(
      path.join(peerHome, "topics", name, "raw", "001-claude.log"),
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: goal }] } })}\n`,
    );
    await mkRunningLock(name, "claude", "/Users/expo/.ensemble/worktrees/run_9ccf15a3");
  }

  // 4) Single-peer host-dispatched running topic (Claude Code UUID scope, like `黑客与画家`)
  await writeFile(
    path.join(peerHome, "topics", "claude-20261224-165918", "meta"),
    `agent=claude\nsession=s-solo\ncwd=/tmp/repos/cloudflare-page\ncreated=2026-12-24 16:59:18 CST\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", "claude-20261224-165918", "state.json"),
    JSON.stringify({ topic: "claude-20261224-165918", agent: "claude", cwd: "/tmp/repos/cloudflare-page", status: "running", goal: "单路静态站部署提交" }),
  );
  await writeFile(
    path.join(peerHome, "topics", "claude-20261224-165918", "raw", "001-claude.log"),
    `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "deploying site" }] } })}\n`,
  );
  await mkRunningLock("claude-20261224-165918", "claude", "/tmp/repos/cloudflare-page");
  await writeFile(
    path.join(peerHome, "current", "85e33496-70e9-4a3b-b1ab-92fcdee4f433", ".topics"),
    "claude-20261224-165918\n",
  );
  await writeFile(
    path.join(peerHome, "current", "85e33496-70e9-4a3b-b1ab-92fcdee4f433", "claude"),
    "claude-20261224-165918\n",
  );

  // 5) Real deadlocked residual lock topic (dead pid=999999, 2h old) for Ops recovery test
  const deadTopic = "deadlock-20261224-110000";
  const deadLockDir = path.join(peerHome, "topics", deadTopic, "lock");
  await writeFile(
    path.join(peerHome, "topics", deadTopic, "meta"),
    `agent=qoder\nsession=s-dead\ncwd=/tmp/repos/agent-ensemble\ncreated=2026-12-24 11:00:00 CST\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", deadTopic, "state.json"),
    JSON.stringify({ topic: deadTopic, agent: "qoder", cwd: "/tmp/repos/agent-ensemble", status: "running", goal: "残留锁待清理审计任务" }),
  );
  await writeFile(
    path.join(peerHome, "topics", deadTopic, "raw", "001-qoder.log"),
    "started audit\n",
  );
  await writeFile(path.join(deadLockDir, "pid"), "999999\n");
  await writeFile(
    path.join(deadLockDir, "info"),
    "agent=qoder\ncwd=/tmp/repos/agent-ensemble\ntimeout=1800\nuses=\n",
  );
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
  await fs.utimes(deadLockDir, twoHoursAgo, twoHoursAgo);

  // 6) Historical failed topic WITHOUT meta (must still show `meta 缺失` badge!)
  await writeFile(
    path.join(peerHome, "topics", "failed-nometa-20261224-120000", "raw", "001-codex.log"),
    `{"type":"error","message":"boom"}\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", "failed-nometa-20261224-120000", "state.json"),
    JSON.stringify({ topic: "failed-nometa-20261224-120000", agent: "codex", cwd: "/tmp/repos/old", status: "failed", goal: "首轮失败且缺少 meta 的历史话题" }),
  );

  // 7) Historical completed multi-branch family (for `最近编排` mode)
  const doneRoot = "claude-20261223-100000";
  await writeFile(
    path.join(peerHome, "topics", doneRoot, "meta"),
    `agent=claude\nsession=s-done\ncwd=/tmp/repos/agent-peer\ncreated=2026-12-23 10:00:00 CST\n`,
  );
  await writeFile(path.join(peerHome, "topics", doneRoot, "branches"), `${doneRoot}.b1-done\n`);
  await writeFile(
    path.join(peerHome, "topics", doneRoot, "raw", "001-claude.log"),
    `{"type":"result","result":"done"}\n`,
  );
  await writeFile(path.join(peerHome, "topics", doneRoot, "raw", "001-claude.log.answer"), "done\n");
  await writeFile(
    path.join(peerHome, "topics", `${doneRoot}.b1-done`, "parent"),
    `${doneRoot}\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", `${doneRoot}.b1-done`, "meta"),
    `agent=claude\nsession=s-done-b1\ncwd=/tmp/repos/agent-peer\ncreated=2026-12-23 10:01:00 CST\n`,
  );
  await writeFile(path.join(peerHome, "topics", `${doneRoot}.b1-done`, "merged"), "2026-12-23 10:10:00 CST\n");
  await writeFile(
    path.join(peerHome, "topics", `${doneRoot}.b1-done`, "raw", "001-claude.log"),
    `{"type":"result","result":"merged"}\n`,
  );
  await writeFile(
    path.join(peerHome, "topics", `${doneRoot}.b1-done`, "raw", "001-claude.log.answer"),
    "merged\n",
  );

  return peerHome;
}

async function clickPoint(win, pt, tremor = { dx: 0, dy: 0 }) {
  assert(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y), `invalid click point: ${JSON.stringify(pt)}`);
  win.webContents.sendInputEvent({
    type: "mouseDown",
    x: pt.x,
    y: pt.y,
    button: "left",
    clickCount: 1,
  });
  await sleep(30);
  if (tremor.dx || tremor.dy) {
    win.webContents.sendInputEvent({
      type: "mouseMove",
      x: pt.x + tremor.dx,
      y: pt.y + tremor.dy,
      button: "left",
    });
    await sleep(20);
  }
  win.webContents.sendInputEvent({
    type: "mouseUp",
    x: pt.x + tremor.dx,
    y: pt.y + tremor.dy,
    button: "left",
    clickCount: 1,
  });
  await sleep(140);
}

async function doubleClickPoint(win, pt) {
  for (const count of [1, 2]) {
    win.webContents.sendInputEvent({ type: "mouseDown", x: pt.x, y: pt.y, button: "left", clickCount: count });
    await sleep(25);
    win.webContents.sendInputEvent({ type: "mouseUp", x: pt.x, y: pt.y, button: "left", clickCount: count });
    await sleep(25);
  }
  await sleep(140);
}

async function hoverPoint(win, pt) {
  win.webContents.sendInputEvent({ type: "mouseMove", x: Math.max(0, pt.x - 40), y: pt.y });
  await sleep(40);
  win.webContents.sendInputEvent({ type: "mouseMove", x: pt.x, y: pt.y });
  await sleep(220);
}

async function dragPoints(win, from, to, steps = 8) {
  assert(from && to, `invalid drag points: ${JSON.stringify({ from, to })}`);
  win.webContents.sendInputEvent({
    type: "mouseDown",
    x: from.x,
    y: from.y,
    button: "left",
    clickCount: 1,
  });
  await sleep(35);
  for (let i = 1; i <= steps; i += 1) {
    win.webContents.sendInputEvent({
      type: "mouseMove",
      x: Math.round(from.x + ((to.x - from.x) * i) / steps),
      y: Math.round(from.y + ((to.y - from.y) * i) / steps),
      button: "left",
    });
    await sleep(22);
  }
  win.webContents.sendInputEvent({
    type: "mouseUp",
    x: to.x,
    y: to.y,
    button: "left",
    clickCount: 1,
  });
  await sleep(160);
}

async function pressKey(win, keyCode, modifiers = []) {
  win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  await sleep(25);
  win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  await sleep(140);
}

async function getRect(win, selector) {
  return win.webContents.executeJavaScript(`
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
      };
    })();
  `);
}

async function scrollIntoViewAndGetRect(win, selector) {
  return win.webContents.executeJavaScript(`
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return {
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
      };
    })();
  `);
}

async function readInspector(win) {
  return win.webContents.executeJavaScript(`
    (() => {
      const pane = document.querySelector('[data-inspector-topic]');
      const dock = document.querySelector('[data-inspector-dock]');
      const rect = pane?.getBoundingClientRect();
      return {
        topic: pane?.getAttribute('data-inspector-topic') || null,
        width: rect ? Math.round(rect.width) : 0,
        stackDepth: Number(dock?.getAttribute('data-stack-depth') || '0'),
        search: window.location.search,
        activeTab: document.querySelector('[data-inspector-tab][aria-selected="true"]')?.getAttribute('data-inspector-tab') || null,
        hasMetaMissingBadge: [...document.querySelectorAll('.inspector-badges *')]
          .some((el) => el.textContent?.trim() === 'meta 缺失'),
      };
    })();
  `);
}

async function waitUntil(win, expr, timeoutMs = 8000, label = "condition") {
  await win.webContents.executeJavaScript(`
    new Promise((resolve, reject) => {
      const deadline = Date.now() + ${timeoutMs};
      const tick = () => {
        if (${expr}) return resolve(true);
        if (Date.now() > deadline) return reject(new Error(${JSON.stringify("timeout waiting for " + label)}));
        setTimeout(tick, 40);
      };
      tick();
    });
  `);
}

async function run() {
  const peerHome = await createFixturePeerHome();
  const srv = createServer({
    peerHome,
    publicDir: PUBLIC_DIR,
    enableAiSummary: false,
    overviewIntervalMs: 300,
    procInspector: {
      inspectProcess(pid) {
        if (pid === process.pid) {
          return {
            pid,
            alive: true,
            zombie: false,
            unknown: false,
            command: "peer-bin ask",
            elapsedSec: 12,
          };
        }
        return {
          pid,
          alive: false,
          zombie: false,
          unknown: false,
          command: null,
          elapsedSec: null,
        };
      },
      listChildren() {
        return [];
      },
    },
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  const url = `http://127.0.0.1:${port}/`;

  const errors = [];
  const passedCases = [];

  await app.whenReady();
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  win.webContents.on("console-message", (details) => {
    const level = typeof details === "object" ? details.level : arguments[1];
    const message = typeof details === "object" ? details.message : arguments[2];
    if (level === "error" || level >= 3) errors.push(`console:${message}`);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    errors.push(`render-gone:${details.reason}`);
  });

  const recordCase = async (id, fn) => {
    const t0 = Date.now();
    await fn();
    passedCases.push({ id, ms: Date.now() - t0 });
  };

  async function waitLoaded() {
    await waitUntil(
      win,
      `document.querySelector('[data-peer-shell]')?.getAttribute('data-overview-loaded') === 'true'`,
      10000,
      "overview loaded",
    );
    await win.webContents.executeJavaScript(`
      if (!window.__e2eErrorHooksInstalled) {
        window.__e2eErrorHooksInstalled = true;
        window.__e2ePageErrors = [];
        window.addEventListener('error', (e) => window.__e2ePageErrors.push('error:' + (e.message || e.error)));
        window.addEventListener('unhandledrejection', (e) => window.__e2ePageErrors.push('rejection:' + String(e.reason)));
      }
    `);
  }

  try {
    await win.loadURL(url);
    await waitLoaded();

    // =========================================================================
    // P0-05: Deadlock recovery end-to-end (Board Attention -> Clear Deadlock -> Disk & Alerts update)
    // =========================================================================
    await recordCase("P0-05:deadlock-clear-e2e", async () => {
      const alertTextBefore = await win.webContents.executeJavaScript(
        `document.querySelector('[data-topbar-item="alerts"]')?.textContent?.trim()`,
      );
      assert(alertTextBefore?.includes("1 告警"), `expected 1 告警 before clear, got ${alertTextBefore}`);

      // Click the deadlocked card in Board Attention column
      const deadCard = await scrollIntoViewAndGetRect(win, '[data-topic-card="deadlock-20261224-110000"]');
      await clickPoint(win, deadCard);
      assert((await readInspector(win)).topic === "deadlock-20261224-110000", "deadlock card click failed");

      // Click `清理残留锁` -> confirm modal -> lock directory removed & alerts drop to 0
      await clickPoint(win, await getRect(win, '[data-inspector-action="clear-deadlock"]'));
      await waitUntil(win, `Boolean(document.querySelector('[role="dialog"]'))`, 3000, "clear-deadlock dialog");
      await sleep(220); // let dialog entrance animation settle
      const confirmRect = await win.webContents.executeJavaScript(`
        (() => {
          const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.includes('确认清理'));
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })();
      `);
      await clickPoint(win, confirmRect);
      await waitUntil(
        win,
        `document.querySelector('[data-topbar-item="alerts"]')?.textContent?.includes('0 告警')`,
        5000,
        "alerts drop to 0",
      );
      let lockExists = true;
      try {
        await fs.stat(path.join(peerHome, "topics", "deadlock-20261224-110000", "lock"));
      } catch {
        lockExists = false;
      }
      assert(!lockExists, "deadlock lock dir still exists on disk after clear");
    });

    // =========================================================================
    // P0-04: Board real clicks, nested child expand & drill stack, 3-segment scope switch
    // =========================================================================
    await recordCase("P0-04:board-family-drill-and-scopes", async () => {
      const forkCard = await scrollIntoViewAndGetRect(
        win,
        '[data-topic-card="fork-20261224-165757"] .topic-card-title',
      );
      await clickPoint(win, forkCard);
      assert((await readInspector(win)).topic === "fork-20261224-165757", "Board root card click failed");

      // Ensure child list is expanded (running families auto-expand; toggle if closed)
      if (!(await getRect(win, '[data-child-row="fork-20261224-165757.b1-world"]'))) {
        await clickPoint(win, await scrollIntoViewAndGetRect(win, '[data-children-toggle="fork-20261224-165757"]'));
      }
      const childRow = await scrollIntoViewAndGetRect(win, '[data-child-row="fork-20261224-165757.b1-world"]');
      await clickPoint(win, childRow);
      const insp = await readInspector(win);
      assert(
        insp.topic === "fork-20261224-165757.b1-world" &&
          insp.stackDepth === 2 &&
          insp.search.includes("stack=fork-20261224-165757%2Cfork-20261224-165757.b1-world"),
        `Board child row drill failed: ${JSON.stringify(insp)}`,
      );

      // Verify Board card shows subtle Host origin chip for single-peer host dispatch
      assert(
        await win.webContents.executeJavaScript(
          `Boolean(document.querySelector('[data-topic-card="claude-20261224-165918"] [data-topic-host="claude (85e33496)"]'))`,
        ),
        "Board card missing host origin chip for 1-peer Claude Code session",
      );

      // 3-segment scope toggle: orchestrated -> all -> roots
      await clickPoint(win, await getRect(win, '[data-board-scope="orchestrated"]'));
      assert(
        !(await getRect(win, '[data-topic-card="claude-20261224-165918"]')),
        "Board 含子Peer should hide solo root card",
      );
      await clickPoint(win, await getRect(win, '[data-board-scope="all"]'));
      assert(
        Boolean(await scrollIntoViewAndGetRect(win, '[data-topic-card="fork-20261224-165757.b2-tech"]')),
        "Board 全部 should flatten child peer as top-level card",
      );
      await clickPoint(win, await getRect(win, '[data-board-scope="roots"]'));
    });

    // =========================================================================
    // P0-06: Stop-round safe cancel dialog + GC preview dialog & Escape close
    // =========================================================================
    await recordCase("P0-06:stop-round-cancel-and-gc-dialog", async () => {
      // Currently on running branch fork-20261224-165757.b1-world -> open Stop Round dialog and cancel safely
      await clickPoint(win, await getRect(win, '[data-inspector-action="stop-round"]'));
      await waitUntil(win, `Boolean(document.querySelector('[role="dialog"]'))`, 3000, "stop-round dialog");
      const cancelRect = await win.webContents.executeJavaScript(`
        (() => {
          const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent?.includes('取消'));
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })();
      `);
      await clickPoint(win, cancelRect);
      await waitUntil(win, `!document.querySelector('[role="dialog"]')`, 3000, "stop-round dialog closed");

      // Open GC preview dialog and close via Escape
      await clickPoint(win, await getRect(win, '[data-topbar-item="gc"]'));
      await waitUntil(win, `Boolean(document.querySelector('[role="dialog"]'))`, 4000, "GC dialog open");
      await pressKey(win, "Escape");
      await waitUntil(win, `!document.querySelector('[role="dialog"]')`, 3000, "GC dialog closed on Escape");
    });

    // =========================================================================
    // P1-02: Inspector 5 Tabs (Live SSE stream, Flow node drill, Transcript + Board, Plan table, Branches drill)
    // =========================================================================
    await recordCase("P1-02:inspector-5-tabs-and-live-sse", async () => {
      // Select forkRoot directly on Board (anchor root with active child defaults to Live global progress!)
      await clickPoint(
        win,
        await scrollIntoViewAndGetRect(win, '[data-topic-card="fork-20261224-165757"] .topic-card-title'),
      );
      assert((await readInspector(win)).topic === "fork-20261224-165757", "failed selecting forkRoot");

      // Global Live Progress on parent anchor renders child list & drills without empty-log state
      await clickPoint(win, await getRect(win, '[data-inspector-tab="live"]'));
      await waitUntil(
        win,
        `Boolean(document.querySelector('[data-live-global-progress]')) && Boolean(document.querySelector('[data-live-family-node="fork-20261224-165757.b2-tech"]'))`,
        4000,
        "Global Live Progress card on parent topic",
      );

      // Plan tab renders markdown table & decisions
      await clickPoint(win, await getRect(win, '[data-inspector-tab="plan"]'));
      await waitUntil(
        win,
        `document.body.innerText.includes('国际政经采集') && document.body.innerText.includes('交叉去重')`,
        3000,
        "Plan tab table and decision",
      );

      // Transcript tab renders turn + shared board entry
      await clickPoint(win, await getRect(win, '[data-inspector-tab="transcript"]'));
      await waitUntil(
        win,
        `document.body.innerText.includes('拆解两路资讯调研')`,
        3000,
        "Transcript shared board entry",
      );

      // Flow tab renders topology DAG and clicking a branch node drills forward!
      await clickPoint(win, await getRect(win, '[data-inspector-tab="flow"]'));
      await waitUntil(
        win,
        `Boolean(document.querySelector('[data-flow-node="fork-20261224-165757.b2-tech"]'))`,
        5000,
        "FlowView topology node",
      );
      await clickPoint(win, await scrollIntoViewAndGetRect(win, '[data-flow-node="fork-20261224-165757.b2-tech"]'));
      const afterFlowDrill = await readInspector(win);
      assert(
        afterFlowDrill.topic === "fork-20261224-165757.b2-tech" && afterFlowDrill.stackDepth === 2,
        `Flow node click did not drill: ${JSON.stringify(afterFlowDrill)}`,
      );

      // Live tab renders single-node Latest Progress card AND streams real NDJSON append via SSE!
      await clickPoint(win, await getRect(win, '[data-inspector-tab="live"]'));
      await waitUntil(
        win,
        `Boolean(document.querySelector('[data-live-latest-progress]'))`,
        3000,
        "Single-node Live Latest Progress card",
      );
      const marker = "E2E_LIVE_STREAM_MARKER_991";
      await fs.appendFile(
        path.join(peerHome, "topics", "fork-20261224-165757.b2-tech", "raw", "001-claude.log"),
        `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: marker }] } })}\n`,
      );
      await waitUntil(
        win,
        `document.querySelector('[data-live-latest-progress]')?.textContent?.includes(${JSON.stringify(marker)}) && document.body.innerText.includes(${JSON.stringify(marker)})`,
        5000,
        "Live SSE append event and Latest Progress card update",
      );

      // Back to forkRoot -> verify anchor control-plane bar -> Branches tab -> click b1-world drills forward & mounts live composer
      await clickPoint(win, await getRect(win, '[data-nav-action="back"]'));
      assert((await readInspector(win)).topic === "fork-20261224-165757", "back from Flow drill failed");
      await waitUntil(
        win,
        `Boolean(document.querySelector('[data-inspector-composer]') && document.querySelector('[data-composer-readonly]'))`,
        2500,
        "anchor topic readonly control-plane footer",
      );
      await clickPoint(win, await getRect(win, '[data-inspector-tab="branches"]'));
      const branchBtn = await win.webContents.executeJavaScript(`
        (() => {
          const btn = [...document.querySelectorAll('.inspector button')].find((b) => b.textContent?.includes('b1-world'));
          if (!btn) return null;
          btn.scrollIntoView({ block: 'center' });
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })();
      `);
      await clickPoint(win, branchBtn);
      assert((await readInspector(win)).topic === "fork-20261224-165757.b1-world", "Branches row drill failed");
      await waitUntil(
        win,
        `Boolean(document.querySelector('[data-composer-input]') && document.querySelector('[data-composer-send]'))`,
        2500,
        "drilled persistent branch interactive message composer",
      );
    });

    // =========================================================================
    // P1-03: Infinite router hover history popover + keyboard Alt+Left/Alt+Right/Escape
    // =========================================================================
    await recordCase("P1-03:infinite-router-popover-and-shortcuts", async () => {
      // Currently at depth 2 (forkRoot -> b1-world)
      const backRect = await getRect(win, '[data-nav-action="back"]');
      await hoverPoint(win, backRect);
      await waitUntil(win, `Boolean(document.querySelector('[data-route-stack-menu="back"]'))`, 2500, "back route popover");

      // Alt+Left navigates back to forkRoot, Alt+Right navigates forward to b1-world
      await pressKey(win, "Left", ["alt"]);
      assert((await readInspector(win)).topic === "fork-20261224-165757", "Alt+Left did not navigate back");
      await pressKey(win, "Right", ["alt"]);
      assert((await readInspector(win)).topic === "fork-20261224-165757.b1-world", "Alt+Right did not navigate forward");

      // Escape pops drilled depth back to forkRoot
      await pressKey(win, "Escape");
      assert((await readInspector(win)).topic === "fork-20261224-165757", "Escape did not pop drilled topic");
    });

    // =========================================================================
    // P2-01: Pin / Unpin topic into Pinned column
    // =========================================================================
    await recordCase("P2-01:pin-and-unpin-topic", async () => {
      const pinBtn = await win.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('.inspector button[aria-label="置顶关注"]');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })();
      `);
      await clickPoint(win, pinBtn);
      await waitUntil(
        win,
        `document.querySelector('[data-column="pinned"]')?.getAttribute('data-collapsed') === 'false' && Boolean(document.querySelector('[data-column="pinned"] [data-topic-card="fork-20261224-165757"]'))`,
        3000,
        "pinned column expanded with topic",
      );
      const unpinBtn = await win.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('.inspector button[aria-label="取消置顶"]');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })();
      `);
      await clickPoint(win, unpinBtn);
      await waitUntil(
        win,
        `document.querySelector('[data-column="pinned"]')?.getAttribute('data-collapsed') === 'true'`,
        3000,
        "pinned column re-collapsed when empty",
      );
    });

    // =========================================================================
    // P0-07: Tree view hierarchy, 含子Peer filter, and real click
    // =========================================================================
    await recordCase("P0-07:tree-view-scope-and-click", async () => {
      await clickPoint(win, await getRect(win, '[data-topbar-item="view-tree"]'));
      await waitUntil(win, `document.body.innerText.includes('b2-tech')`, 4000, "TreeView mounted");

      await clickPoint(win, await getRect(win, '[data-board-scope="orchestrated"]'));
      await sleep(100);
      assert(
        !(await win.webContents.executeJavaScript(`document.body.innerText.includes('单路静态站部署提交')`)),
        "TreeView 含子Peer should hide solo root",
      );

      const treeChild = await win.webContents.executeJavaScript(`
        (() => {
          const row = [...document.querySelectorAll('.tree-row, [role="treeitem"], button')].find(
            (el) => el.textContent?.includes('科技新闻采集') && !el.closest('.inspector'),
          );
          if (!row) return null;
          row.scrollIntoView({ block: 'center' });
          const r = row.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })();
      `);
      await clickPoint(win, treeChild);
      assert((await readInspector(win)).topic === "fork-20261224-165757.b2-tech", "TreeView child click failed");
      await clickPoint(win, await getRect(win, '[data-board-scope="roots"]'));
    });

    // =========================================================================
    // P0-01: Canvas real mouse clicks across ALL node kinds (worker, tremor, fork root/child, host, board, solo)
    // =========================================================================
    await recordCase("P0-01:canvas-all-node-real-clicks", async () => {
      await clickPoint(win, await getRect(win, '[data-topbar-item="view-canvas"]'));
      await waitUntil(win, `Boolean(document.querySelector('[data-peer-canvas]'))`, 5000, "CanvasView mounted");
      await sleep(220);

      // P2-04: Ensemble title has zero duplication
      const clusterTitles = await win.webContents.executeJavaScript(
        `[...document.querySelectorAll('.canvas-cluster-title')].map((el) => el.textContent?.trim())`,
      );
      assert(
        !clusterTitles.some((t) => t && t.includes("run_9ccf15a3 · run_9ccf15a3")),
        `Duplicate ensemble title: ${JSON.stringify(clusterTitles)}`,
      );

      // Worker 1 click + Turn-1 running hides `meta 缺失`
      await clickPoint(win, await getRect(win, '[data-canvas-node="claude-20261224-171258"]'));
      const iW1 = await readInspector(win);
      assert(iW1.topic === "claude-20261224-171258", `click w1 failed: ${iW1.topic}`);
      assert(!iW1.hasMetaMissingBadge, "Turn-1 running topic falsely showed meta 缺失");

      // Worker 2 click with 2px trackpad tremor
      await clickPoint(win, await getRect(win, '[data-canvas-node="claude-20261224-171259"]'), { dx: 2, dy: 1 });
      assert((await readInspector(win)).topic === "claude-20261224-171259", "2px tremor click failed");

      // Fork root click
      await clickPoint(win, await getRect(win, '[data-canvas-node="fork-20261224-165757"]'));
      assert((await readInspector(win)).topic === "fork-20261224-165757", "fork root click failed");

      // Fork child click -> keeps stack
      await clickPoint(win, await getRect(win, '[data-canvas-node="fork-20261224-165757.b2-tech"]'));
      const iChild = await readInspector(win);
      assert(
        iChild.topic === "fork-20261224-165757.b2-tech" &&
          iChild.search.includes("stack=fork-20261224-165757%2Cfork-20261224-165757.b2-tech"),
        `fork child click stack failed: ${JSON.stringify(iChild)}`,
      );

      // Shared Board hub click -> selects root
      await clickPoint(win, await getRect(win, '[data-canvas-node="board:fork-20261224-165757"]'));
      assert((await readInspector(win)).topic === "fork-20261224-165757", "board hub click failed");

      // Synthesized HOST AGENT node click -> selects real worker, never host:*
      await clickPoint(win, await getRect(win, '[data-canvas-kind="host"]'));
      const iHost = await readInspector(win);
      assert(iHost.topic && !iHost.topic.startsWith("host:"), `host click opened invalid topic: ${iHost.topic}`);

      // Single-peer host-dispatched node click -> ALSO shows Host -> 1 sub-peer on Canvas AND HOST metadata in Inspector!
      assert(
        Boolean(
          await win.webContents.executeJavaScript(
            `[...document.querySelectorAll('.canvas-cluster-title')].some((el) => el.textContent?.includes('主 Agent · claude (85e33496)'))`,
          ),
        ),
        "1-peer host dispatch missing Host Coordinator cluster on Canvas",
      );
      await clickPoint(win, await getRect(win, '[data-canvas-node="claude-20261224-165918"]'));
      assert((await readInspector(win)).topic === "claude-20261224-165918", "1-peer child node click failed");
      assert(
        await win.webContents.executeJavaScript(
          `Boolean(document.querySelector('[data-inspector-host="claude (85e33496)"]'))`,
        ),
        "Inspector missing HOST origin metadata for 1-peer topic",
      );
    });

    // =========================================================================
    // P0-02: Canvas node drag, immediate post-drag click, cluster header drag, Auto reset
    // =========================================================================
    await recordCase("P0-02:canvas-node-cluster-drag-and-auto-reset", async () => {
      const readNodePos = (id) =>
        win.webContents.executeJavaScript(`
          (() => {
            const el = document.querySelector(${JSON.stringify(`[data-canvas-node="${id}"]`)});
            return { left: el?.style.left, top: el?.style.top };
          })();
        `);
      const origW3 = await readNodePos("claude-20261224-171301");
      const beforeTopic = (await readInspector(win)).topic;

      // Drag node w3
      const w3Rect = await getRect(win, '[data-canvas-node="claude-20261224-171301"]');
      await dragPoints(win, w3Rect, { x: w3Rect.x + 52, y: w3Rect.y + 28 });
      const movedW3 = await readNodePos("claude-20261224-171301");
      assert(movedW3.left !== origW3.left || movedW3.top !== origW3.top, "node drag did not move node");
      assert((await readInspector(win)).topic === beforeTopic, "node drag must not switch Inspector");

      // Immediately click another node after drag
      await clickPoint(win, await getRect(win, '[data-canvas-node="claude-20261224-171258"]'));
      assert((await readInspector(win)).topic === "claude-20261224-171258", "post-drag click swallowed");

      // Drag cluster header moves entire cluster & children together
      const origForkRoot = await readNodePos("fork-20261224-165757");
      const origForkChild = await readNodePos("fork-20261224-165757.b1-world");
      const clusterHead = await getRect(win, '[data-canvas-cluster-drag="fork-20261224-165757"]');
      await dragPoints(win, clusterHead, { x: clusterHead.x + 48, y: clusterHead.y + 30 });
      const movedForkRoot = await readNodePos("fork-20261224-165757");
      const movedForkChild = await readNodePos("fork-20261224-165757.b1-world");
      assert(
        movedForkRoot.left !== origForkRoot.left && movedForkChild.left !== origForkChild.left,
        "cluster header drag did not move root and children together",
      );

      // Click Auto resets BOTH node and cluster offsets
      await clickPoint(win, await getRect(win, '[data-canvas-action="auto"]'));
      assert(
        JSON.stringify(await readNodePos("claude-20261224-171301")) === JSON.stringify(origW3) &&
          JSON.stringify(await readNodePos("fork-20261224-165757")) === JSON.stringify(origForkRoot),
        "Auto reset did not restore node & cluster positions",
      );
    });

    // =========================================================================
    // P0-03: Canvas pan, 2D wheel pan, Ctrl+wheel zoom, double-click Fit, HUD & minimap
    // =========================================================================
    await recordCase("P0-03:canvas-pan-wheel-zoom-minimap-dblclick", async () => {
      const stageRect = await getRect(win, "[data-peer-canvas]");
      const getTransform = () => win.webContents.executeJavaScript(`document.querySelector('.canvas-world')?.style.transform`);
      const getZoom = () => win.webContents.executeJavaScript(`document.querySelector('[data-canvas-action="zoom-reset"]')?.textContent?.trim()`);

      // Drag background pan
      const t0 = await getTransform();
      await dragPoints(
        win,
        { x: Math.round(stageRect.left + 26), y: Math.round(stageRect.bottom - 26) },
        { x: Math.round(stageRect.left + 96), y: Math.round(stageRect.bottom - 66) },
      );
      const t1 = await getTransform();
      assert(t1 !== t0, "background drag pan failed");

      // Normal 2D wheel pan (no modifier)
      win.webContents.sendInputEvent({ type: "mouseWheel", x: stageRect.x, y: stageRect.y, deltaX: -60, deltaY: -40 });
      await sleep(120);
      const t2 = await getTransform();
      assert(t2 !== t1, "2D wheel pan failed");

      // Ctrl+wheel zoom
      const z0 = await getZoom();
      win.webContents.sendInputEvent({
        type: "mouseWheel",
        x: stageRect.x,
        y: stageRect.y,
        deltaX: 0,
        deltaY: -120,
        modifiers: ["control"],
      });
      await sleep(120);
      assert((await getZoom()) !== z0, "Ctrl+wheel zoom failed");

      // Zoom reset to 100%
      await clickPoint(win, await getRect(win, '[data-canvas-action="zoom-reset"]'));
      assert((await getZoom()) === "100%", "zoom-reset did not hit 100%");

      // Minimap click pans viewport + Map toggle off/on
      const tBeforeMini = await getTransform();
      const miniRect = await getRect(win, "[data-canvas-minimap] svg");
      await clickPoint(win, { x: Math.round(miniRect.left + 14), y: Math.round(miniRect.top + 14) });
      assert((await getTransform()) !== tBeforeMini, "minimap click did not pan");
      await clickPoint(win, await getRect(win, '[data-canvas-action="map"]'));
      assert(!(await getRect(win, "[data-canvas-minimap]")), "Map toggle off failed");
      await clickPoint(win, await getRect(win, '[data-canvas-action="map"]'));
      assert(Boolean(await getRect(win, "[data-canvas-minimap]")), "Map toggle on failed");

      // Double-click blank canvas restores Fit
      await doubleClickPoint(win, { x: Math.round(stageRect.left + 26), y: Math.round(stageRect.bottom - 26) });
      assert((await getZoom()) !== "100%", "double-click blank canvas did not trigger Fit");
    });

    // =========================================================================
    // P1-01: Canvas spatial stability across live SSE ticks
    // =========================================================================
    await recordCase("P1-01:canvas-spatial-stability-under-sse", async () => {
      const snap = () =>
        win.webContents.executeJavaScript(`
          [...document.querySelectorAll('[data-canvas-cluster],[data-canvas-node]')].map((el) => [
            el.getAttribute('data-canvas-cluster') || el.getAttribute('data-canvas-node'),
            el.style.left,
            el.style.top,
          ])
        `);
      const before = await snap();
      for (const topic of ["claude-20261224-171301", "claude-20261224-171258", "ens-run_bbb222"]) {
        await fs.appendFile(
          path.join(peerHome, "topics", topic, "raw", "001-claude.log"),
          `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "tick" }] } })}\n`,
        );
      }
      await sleep(1400);
      const after = await snap();
      assert(JSON.stringify(after) === JSON.stringify(before), "Canvas node/cluster coordinates drifted after SSE updates");
    });

    // =========================================================================
    // P1-04: TopBar search (/ shortcut, filter-status reset, Escape clear, Canvas empty state, 含子Peer)
    // =========================================================================
    await recordCase("P1-04:topbar-filters-shortcuts-and-canvas-empty", async () => {
      // Active mode + 含子Peer keeps executing solo cloudflare-page visible (4 active clusters);
      // Recent mode + 含子Peer hides non-orchestrated solo topics compared with 主任务.
      await clickPoint(win, await getRect(win, '[data-board-scope="orchestrated"]'));
      await sleep(100);
      assert(
        (await win.webContents.executeJavaScript(`Number(document.querySelector('[data-peer-canvas]')?.getAttribute('data-canvas-clusters'))`)) === 4,
        "Canvas active + 含子Peer expected 4 executing clusters",
      );
      await clickPoint(win, await getRect(win, '[data-canvas-mode-btn="recent"]'));
      await sleep(100);
      const recentOrchestrated = await win.webContents.executeJavaScript(
        `Number(document.querySelector('[data-peer-canvas]')?.getAttribute('data-canvas-clusters'))`,
      );
      await clickPoint(win, await getRect(win, '[data-board-scope="roots"]'));
      await sleep(100);
      const recentRoots = await win.webContents.executeJavaScript(
        `Number(document.querySelector('[data-peer-canvas]')?.getAttribute('data-canvas-clusters'))`,
      );
      assert(
        recentOrchestrated < recentRoots,
        `Canvas recent 含子Peer (${recentOrchestrated}) should hide solo topics vs 主任务 (${recentRoots})`,
      );
      await clickPoint(win, await getRect(win, '[data-canvas-mode-btn="active"]'));
      await sleep(100);
      assert(
        (await win.webContents.executeJavaScript(`Number(document.querySelector('[data-peer-canvas]')?.getAttribute('data-canvas-clusters'))`)) === 4,
        "Canvas 主任务 expected 4 clusters",
      );

      // `/` focuses search input; unmatched query triggers Canvas empty state; Escape clears query
      await pressKey(win, "/");
      const focused = await win.webContents.executeJavaScript(
        `document.activeElement?.getAttribute('aria-label') === '全局搜索'`,
      );
      assert(focused, "`/` shortcut did not focus global search");
      await win.webContents.executeJavaScript(`
        (() => {
          const input = document.querySelector('[aria-label="全局搜索"]');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(input, 'NO_MATCH_XYZ_999');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        })();
      `);
      await waitUntil(win, `Boolean(document.querySelector('.canvas-empty-card'))`, 2500, "Canvas empty card");
      assert(Boolean(await getRect(win, '[data-topbar-item="filter-status"]')), "filter-status reset pill missing");
      await clickPoint(win, await getRect(win, '[data-topbar-item="filter-status"]'));
      await waitUntil(win, `!document.querySelector('.canvas-empty-card')`, 2500, "Canvas restored after filter reset");
    });

    // =========================================================================
    // P2-02: Inspector Dock wide toggle + collapse to 0 + auto-expand on Canvas card click
    // =========================================================================
    await recordCase("P2-02:inspector-wide-collapse-and-auto-expand", async () => {
      const wBefore = (await readInspector(win)).width;
      await clickPoint(win, await getRect(win, '[data-inspector-action="toggle-wide"]'));
      await sleep(160);
      const wWide = (await readInspector(win)).width;
      assert(wWide > wBefore + 120, `wide toggle did not widen Inspector (${wBefore} -> ${wWide})`);
      await clickPoint(win, await getRect(win, '[data-inspector-action="toggle-wide"]'));
      await sleep(160);

      // Collapse Inspector via topbar button -> width becomes 0 -> click a Canvas card -> auto-expands!
      await clickPoint(win, await getRect(win, '[data-topbar-item="inspector"]'));
      await sleep(180);
      assert((await readInspector(win)).width <= 2, "Inspector did not collapse");
      await clickPoint(win, await getRect(win, '[data-canvas-node="claude-20261224-171259"]'));
      await sleep(200);
      const afterExpand = await readInspector(win);
      assert(afterExpand.width > 300 && afterExpand.topic === "claude-20261224-171259", `card click failed to auto-expand Inspector: ${JSON.stringify(afterExpand)}`);
    });

    // =========================================================================
    // P2-03 & P2-04: Tab drag reorder + theme toggle + reload persistence + failed-nometa badge check
    // =========================================================================
    await recordCase("P2-03:tab-drag-theme-and-reload-persistence", async () => {
      const flowTab = await getRect(win, '[data-inspector-tab="flow"]');
      const liveTab = await getRect(win, '[data-inspector-tab="live"]');
      await dragPoints(win, flowTab, liveTab);
      await clickPoint(win, await getRect(win, '[data-canvas-mode-btn="recent"]'));
      await sleep(140);
      await clickPoint(win, await getRect(win, '[data-topbar-item="theme"]'));
      await sleep(100);
      assert((await win.webContents.executeJavaScript(`document.documentElement.dataset.theme`)) === "light", "light theme failed");

      await win.loadURL(url);
      await waitLoaded();
      await waitUntil(win, `Boolean(document.querySelector('[data-peer-canvas]'))`, 5000, "persisted CanvasView mounted");
      const persisted = await win.webContents.executeJavaScript(`
        ({
          theme: document.documentElement.dataset.theme,
          hasCanvas: Boolean(document.querySelector('[data-peer-canvas]')),
          canvasMode: document.querySelector('[data-peer-canvas]')?.getAttribute('data-canvas-mode'),
          tabs: [...document.querySelectorAll('[data-inspector-tab]')].map((el) => el.getAttribute('data-inspector-tab')),
        })
      `);
      assert(
        persisted.theme === "light" &&
          persisted.hasCanvas &&
          persisted.canvasMode === "recent" &&
          persisted.tabs[0] === "flow",
        `reload persistence mismatch: ${JSON.stringify(persisted)}`,
      );
      // Restore dark theme
      await clickPoint(win, await getRect(win, '[data-topbar-item="theme"]'));
      await sleep(80);
    });

    // =========================================================================
    // P2-05: Deep-link cold load (?topic=...&stack=...) + missing topic graceful prune + failed metaMissing badge
    // =========================================================================
    await recordCase("P2-05:deep-link-stack-and-failed-meta-missing", async () => {
      await win.loadURL(`${url}?topic=fork-20261224-165757.b1-world&stack=fork-20261224-165757%2Cfork-20261224-165757.b1-world`);
      await waitLoaded();
      await sleep(160);
      const dl = await readInspector(win);
      assert(dl.topic === "fork-20261224-165757.b1-world" && dl.stackDepth === 2, `deep-link restore failed: ${JSON.stringify(dl)}`);

      // Deep-link to failed topic without meta -> MUST show amber `meta 缺失`
      await win.loadURL(`${url}?topic=failed-nometa-20261224-120000`);
      await waitLoaded();
      await sleep(160);
      const failedDl = await readInspector(win);
      assert(failedDl.topic === "failed-nometa-20261224-120000" && failedDl.hasMetaMissingBadge, `failed-nometa badge missing: ${JSON.stringify(failedDl)}`);

      // Deep-link to nonexistent topic -> gracefully prunes/falls back without crash
      await win.loadURL(`${url}?topic=ghost-deleted-topic-999`);
      await waitLoaded();
      await sleep(160);
      assert((await readInspector(win)).topic !== "ghost-deleted-topic-999", "missing deep-link topic was not pruned");
    });

    // =========================================================================
    // P3-01: 4-width responsive geometry across Board, Tree, and Canvas (12 view×width combinations)
    // =========================================================================
    await recordCase("P3-01:responsive-geometry-12-matrix", async () => {
      for (const viewBtn of ["view-board", "view-tree", "view-canvas"]) {
        await clickPoint(win, await getRect(win, `[data-topbar-item="${viewBtn}"]`));
        await sleep(160);
        for (const [w, h] of WIDTHS) {
          win.setContentSize(w, h);
          await sleep(90);
          const geom = await win.webContents.executeJavaScript(`
            (() => {
              const topbar = document.querySelector('.topbar');
              const scope = document.querySelector('[data-topbar-item="board-scope"]');
              const stage = document.querySelector('[data-peer-canvas]');
              const hud = document.querySelector('[data-canvas-hud]');
              const tr = topbar?.getBoundingClientRect();
              const sr = stage?.getBoundingClientRect();
              const hr = hud?.getBoundingClientRect();
              const scr = scope?.getBoundingClientRect();
              return {
                width: window.innerWidth,
                topbarOverflowX: topbar ? topbar.scrollWidth > topbar.clientWidth + 1 : false,
                docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
                scopeOk: Boolean(scr && tr && scr.width > 90 && scr.right <= tr.right + 1),
                hudOk: !stage || Boolean(sr && hr && hr.left >= sr.left - 1 && hr.right <= sr.right + 1 && hr.bottom <= sr.bottom + 1),
              };
            })();
          `);
          assert(
            !geom.topbarOverflowX && !geom.docOverflowX && geom.scopeOk && geom.hudOk,
            `geometry failure at ${viewBtn}@${w}: ${JSON.stringify(geom)}`,
          );
        }
      }
    });

    // =========================================================================
    // P3-02: Zero console/page/unhandledrejection errors across entire journey
    // =========================================================================
    await recordCase("P3-02:zero-runtime-errors", async () => {
      const pageErrors = await win.webContents.executeJavaScript(`window.__e2ePageErrors || []`);
      assert(errors.length === 0 && pageErrors.length === 0, `runtime errors: ${JSON.stringify({ errors, pageErrors })}`);
    });

    console.log(
      JSON.stringify(
        {
          ok: true,
          totalCases: passedCases.length,
          passedCases,
          errors,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    const diag = await win.webContents
      .executeJavaScript(`({
        alerts: document.querySelector('[data-topbar-item="alerts"]')?.textContent?.trim(),
        dialog: Boolean(document.querySelector('[role="dialog"]')),
        dialogText: document.querySelector('[role="dialog"]')?.innerText?.slice(0, 200) || null,
        dialogBtns: [...document.querySelectorAll('[role="dialog"] button')].map((b) => ({ text: b.textContent?.trim(), disabled: b.disabled, rect: b.getBoundingClientRect().toJSON() })),
        toasts: [...document.querySelectorAll('[class*="fixed"] span')].map((s) => s.textContent?.trim()).filter(Boolean),
        topic: document.querySelector('[data-inspector-topic]')?.getAttribute('data-inspector-topic'),
      })`)
      .catch(() => null);
    console.error("E2E DIAG:", JSON.stringify({ passedCases, diag, errors }, null, 2));
    throw err;
  } finally {
    win.destroy();
    await new Promise((resolve) => srv.close(resolve));
    await fs.rm(peerHome, { recursive: true, force: true });
  }
}

run()
  .then(() => app.exit(0))
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
