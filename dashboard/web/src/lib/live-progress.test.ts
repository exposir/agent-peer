import { describe, expect, it } from "vitest";

import { makeTopic, makeTurn } from "../test/fixtures";
import {
  buildFamilyLiveProgress,
  buildSingleTopicLiveProgress,
  formatRawEventProgress,
} from "./live-progress";

describe("@partition live-progress", () => {
  it("extracts concise tool command and thinking summaries from raw events", () => {
    const tool = formatRawEventProgress({
      seq: 12,
      kind: "tool_use",
      title: "Bash",
      detail: JSON.stringify({
        command: "go test -count=1 ./internal/board",
      }),
    });
    expect(tool).toMatchObject({
      badge: "Bash",
      summary: "go test -count=1 ./internal/board",
      tone: "amber",
      seq: 12,
    });

    const think = formatRawEventProgress({
      seq: 13,
      kind: "thinking",
      title: "thinking",
      detail: "## 排查鉴权链路\n确认 confirm 接口报错来源",
    });
    expect(think).toMatchObject({
      badge: "thinking",
      summary: "排查鉴权链路",
      tone: "blue",
    });
  });

  it("builds single-node live progress from live stream tail and falls back cleanly", () => {
    const running = makeTopic("child-run", "running", {
      running: {
        pid: 1001,
        alive: true,
        elapsedSec: 125,
        timeoutSec: 600,
        uses: [],
        phase: "running",
        lastLogAgeSec: 2,
        stalled: false,
        latestLogFile: "001-claude.log",
        sid: 1,
        token: "tok",
        children: [],
      },
    });
    const progress = buildSingleTopicLiveProgress(running, {
      logEvents: [
        { seq: 1, kind: "text", title: "assistant", detail: "先检查 auth 模块" },
        {
          seq: 2,
          kind: "tool_use",
          title: "Bash",
          detail: '{"command":"rg confirm server/"}',
        },
        { seq: 3, kind: "usage", title: "turn usage", detail: "tokens=120" },
      ],
    });
    expect(progress.isActive).toBe(true);
    expect(progress.headline).toContain("Bash");
    expect(progress.headline).toContain("rg confirm server/");
    expect(progress.lastOutput).toBe("先检查 auth 模块");
    expect(progress.elapsedSec).toBe(125);

    const idle = makeTopic("child-done", "idle", {
      displaySummary: "完成接口排查并定位 403 根因",
    });
    const idleProgress = buildSingleTopicLiveProgress(idle, {
      turns: [makeTurn(1, "最终结论：token 过期校验缺失")],
    });
    expect(idleProgress.isActive).toBe(false);
    expect(idleProgress.headline).toBe("完成接口排查并定位 403 根因");
    expect(idleProgress.lastOutput).toBe("最终结论：token 过期校验缺失");
  });

  it("aggregates multi-tier recursive subtree, DAG task blocking, and recent board posts", () => {
    const root = makeTopic("arch", "idle", {
      session: "anchor",
      turns: 0,
      branches: ["arch.b1-leadA", "arch.b1-leadB"],
      hasBoard: true,
    });
    const leadA = makeTopic("arch.b1-leadA", "running", {
      parent: "arch",
      branches: ["arch.b1-leadA.b1-impl"],
      displayTitle: "后端调度组",
    });
    const leadB = makeTopic("arch.b1-leadB", "merged", {
      parent: "arch",
      displayTitle: "前端看板组",
      displaySummary: "前端依赖徽章已验收通过",
    });
    const impl = makeTopic("arch.b1-leadA.b1-impl", "running", {
      parent: "arch.b1-leadA",
      displayTitle: "DAG 锁审计",
    });

    const family = buildFamilyLiveProgress(
      root,
      [root, leadA, leadB, impl],
      {
        "arch.b1-leadA": {
          seq: 8,
          kind: "thinking",
          title: "thinking",
          detail: "分析 SQLite WAL 竞争",
        },
        "arch.b1-leadA.b1-impl": {
          seq: 4,
          kind: "tool_use",
          title: "Bash",
          detail: '{"command":"go test ./internal/board"}',
        },
      },
      [
        {
          id: 1,
          title: "契约冻结",
          body: "",
          status: "proved",
          result: "ok",
        },
        {
          id: 2,
          title: "后端实现",
          body: "",
          status: "claimed",
          dependsOn: [1],
          owner: "leadA",
          result: "",
        },
        {
          id: 3,
          title: "联调验收",
          body: "",
          status: "open",
          dependsOn: [2],
          result: "",
        },
      ],
      [
        {
          seq: 1,
          time: "18:01",
          from: "leadA",
          topic: "arch.b1-leadA",
          kind: "post",
          text: "开始实现 DAG 依赖校验",
        },
        {
          seq: 2,
          time: "18:05",
          from: "leadB",
          topic: "arch.b1-leadB",
          kind: "conclusion",
          text: "前端渲染完成",
        },
      ],
    );

    expect(family).not.toBeNull();
    expect(family!.effectiveStatus).toBe("running");
    expect(family!.hasActiveDescendants).toBe(true);
    expect(family!.counts).toMatchObject({
      total: 3,
      running: 2,
      done: 1,
      active: 2,
    });
    // Multi-tier nested child keeps depth=2
    const implNode = family!.descendants.find(
      (n) => n.topic.name === "arch.b1-leadA.b1-impl",
    );
    expect(implNode?.depth).toBe(2);
    expect(implNode?.progressText).toContain("go test ./internal/board");

    // DAG task #3 is blocked by unproved #2
    expect(family!.tasksSummary).toMatchObject({
      total: 3,
      proved: 1,
      claimed: 1,
      blocked: 1,
    });
    const t3 = family!.tasksSummary!.items.find((i) => i.task.id === 3);
    expect(t3?.blockedBy).toEqual([2]);

    // Recent board entries are ordered newest first
    expect(family!.recentBoard.map((e) => e.seq)).toEqual([2, 1]);
    expect(family!.headline).toContain("2/3 路子 Agent 运行中");
    expect(family!.headline).toContain("任务池 1/3 已验证（1 项待前置）");
  });

  it("distinguishes timeout and interrupted children from genuine errors in global headline", () => {
    const root = makeTopic("parent", "idle", {
      branches: ["parent.b1-timeout", "parent.b2-stopped", "parent.b3-ok"],
    });
    const timedOut = makeTopic("parent.b1-timeout", "failed", {
      parent: "parent",
      failureReason: "timeout",
    });
    const stopped = makeTopic("parent.b2-stopped", "failed", {
      parent: "parent",
      failureReason: "interrupted",
    });
    const ok = makeTopic("parent.b3-ok", "idle", {
      parent: "parent",
    });

    const family = buildFamilyLiveProgress(root, [root, timedOut, stopped, ok]);
    expect(family).not.toBeNull();
    expect(family!.counts.timedOut).toBe(1);
    expect(family!.counts.interrupted).toBe(1);
    expect(family!.counts.failed).toBe(0);
    expect(family!.counts.attention).toBe(0);
    expect(family!.headline).toContain("1 路超时");
    expect(family!.headline).toContain("1 路已中断");
    expect(family!.headline).not.toContain("失败");
  });
});
