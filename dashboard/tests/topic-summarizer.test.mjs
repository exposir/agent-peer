import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PeerStore } from "../src/peer-store.mjs";
import {
  TopicSummarizer,
  extractFallbackSummary,
  isDirectAntigravityModel,
  normalizeModelForMagpie,
  parseAiSummaryResponse,
  readCachedAiSummary,
  resolveAgentModel,
} from "../src/topic-summarizer.mjs";

test("extractFallbackSummary strips anchor/branch boilerplate and ignores ANCHOR_READY", () => {
  const anchor = extractFallbackSummary({
    name: "claude-20261222-173329",
    repoName: "ai-home",
    goal: "建立 2026-12-22 今日新闻 3 路并行检索的主话题锚点。请仅回复「ANCHOR_READY」，不要调用任何搜索或代码工具。",
    stateSummary: "ANCHOR_READY",
    branches: [
      "claude-20261222-173329.b1-tech-ai",
      "claude-20261222-173329.b1-china-finance",
    ],
  });
  assert.equal(anchor.title, "2026-12-22 今日新闻 3 路并行检索");
  assert.match(anchor.digest || "", /2 路并行分支/);
  assert.equal(anchor.source, "heuristic");

  const branch = extractFallbackSummary({
    name: "claude-20261222-163324",
    repoName: "harness",
    goal: "任务：把 Vercel `react-best-practices` Skill 吸收到 frontend-refine。",
    stateSummary: "Linus，已完成重构并验证通过。",
  });
  assert.match(branch.title || "", /把 Vercel react-best-practices/);
  assert.equal(branch.digest, "已完成重构并验证通过。");
});

test("resolveAgentModel prefers topic usage model and normalizes effort suffix", () => {
  assert.equal(normalizeModelForMagpie("group/deepseek1214#max"), "group/deepseek1214");
  assert.equal(
    resolveAgentModel({
      agent: "claude",
      topicModel: "claude/claude-opus-5-5",
      peerConfig: { codex_model: "group/deepseek1214#max" },
    }),
    "claude/claude-opus-5-5",
  );
  assert.equal(
    resolveAgentModel({
      agent: "codex",
      topicModel: null,
      peerConfig: { codex_model: "group/deepseek1214#max" },
    }),
    "group/deepseek1214",
  );
  assert.deepEqual(
    parseAiSummaryResponse('```json\n{"title":"飞书无极路由重构","digest":"单抽屉与悬停栈下拉已验证"}\n```'),
    { title: "飞书无极路由重构", digest: "单抽屉与悬停栈下拉已验证" },
  );
});

test("resolveAgentModel keeps agy and Antigravity direct models away from Magpie", () => {
  assert.equal(isDirectAntigravityModel("gemini-4-neon-high"), true);
  assert.equal(isDirectAntigravityModel("gemini-4-carbon#max"), true);
  assert.equal(isDirectAntigravityModel("gemini-helium-preview"), true);
  assert.equal(isDirectAntigravityModel("gemini-hydrogen-2"), true);
  assert.equal(isDirectAntigravityModel("group/deepseek1214[1m]"), false);

  // agy topics always fall back to a Magpie-routable model.
  assert.equal(
    resolveAgentModel({
      agent: "agy",
      topicModel: "gemini-4-neon-high",
      peerConfig: { claude_model: "claude/sonnet", codex_model: "group/x#max" },
      env: {},
    }),
    "claude/sonnet",
  );
  assert.equal(
    resolveAgentModel({
      agent: "agy",
      topicModel: "group/deepseek1214",
      peerConfig: { claude_model: "claude/sonnet", codex_model: "group/x#max" },
      env: { CLAUDE_MAGPIE_MODEL: "env/magpie#max" },
    }),
    "env/magpie",
  );
  assert.equal(
    resolveAgentModel({
      agent: "agy",
      topicModel: "gemini-4-neon-high",
      peerConfig: { codex_model: "group/x#high" },
      env: {},
    }),
    "group/x",
  );
  assert.equal(
    resolveAgentModel({
      agent: "agy",
      topicModel: "gemini-4-neon-high",
      peerConfig: {},
      env: {},
    }),
    "group/deepseek1214[1m]",
  );

  // Direct Antigravity models detected on other agents are also swapped out.
  for (const model of [
    "gemini-4-neon-high",
    "gemini-4-carbon-max",
    "gemini-helium-2",
    "gemini-hydrogen-preview",
  ]) {
    assert.equal(
      resolveAgentModel({
        agent: "claude",
        topicModel: model,
        peerConfig: { codex_model: "group/y#max" },
        env: {},
      }),
      "group/y",
    );
  }

  // claude prefers peerConfig.claude_model / PEER_CLAUDE_MODEL.
  assert.equal(
    resolveAgentModel({
      agent: "claude",
      topicModel: null,
      peerConfig: { claude_model: "claude/sonnet#high", codex_model: "group/y" },
      env: { PEER_CLAUDE_MODEL: "claude/env", CLAUDE_MAGPIE_MODEL: "env/m" },
    }),
    "claude/sonnet",
  );
  assert.equal(
    resolveAgentModel({
      agent: "claude",
      topicModel: null,
      peerConfig: {},
      env: { PEER_CLAUDE_MODEL: "claude/env" },
    }),
    "claude/env",
  );
});

test("TopicSummarizer sends Magpie-safe fallback model for agy topics", async () => {
  const peerHome = await fs.mkdtemp(path.join(os.tmpdir(), "peer-agy-sum-"));
  const topicDir = path.join(peerHome, "topics", "agy-demo");
  await fs.mkdir(path.join(topicDir, "raw"), { recursive: true });
  await fs.writeFile(path.join(topicDir, "meta"), "agent=agy\ncwd=/tmp/agent-peer\n");
  await fs.writeFile(
    path.join(topicDir, "raw", "001-agy.log"),
    `${JSON.stringify({ event: "init", init: { model: "gemini-4-neon-high" } })}\n`,
  );
  await fs.writeFile(
    path.join(topicDir, "state.json"),
    JSON.stringify({ goal: "任务：排查 agy 日志解析", usage: { turns: 1, model: "gemini-4-neon-high" } }),
  );
  await fs.writeFile(
    path.join(peerHome, "config"),
    "agy_model=gemini-4-neon-high\nclaude_model=claude/sonnet\n",
  );

  const store = new PeerStore({ peerHome, watch: false });
  const calls = [];
  const summarizer = new TopicSummarizer({
    peerHome,
    store,
    env: { MAGPIE_API_KEY: "test-key" },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "排查 agy 日志解析",
                  digest: "已补齐 agy stream-json 解析。",
                }),
              },
            },
          ],
        }),
      };
    },
  });

  summarizer.enqueue(["agy-demo"]);
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(calls, ["claude/sonnet"]);

  summarizer.close();
  await fs.rm(peerHome, { recursive: true, force: true });
});

test("TopicSummarizer caches AI summary outside topic dir and skips repeat calls when fingerprint unchanged", async () => {
  const peerHome = await fs.mkdtemp(path.join(os.tmpdir(), "peer-sum-"));
  const topicDir = path.join(peerHome, "topics", "claude-20261222-153334");
  await fs.mkdir(path.join(topicDir, "raw"), { recursive: true });
  await fs.writeFile(
    path.join(topicDir, "meta"),
    "agent=claude\ncwd=/tmp/agent-peer\nsession=s1\n",
  );
  await fs.writeFile(
    path.join(topicDir, "state.json"),
    JSON.stringify({
      goal: "建立本轮 Peer Dashboard 重构的协作主话题锚点。请仅回复「ANCHOR_READY」。",
      summary: "已推送 6f00b21 到 origin/main。",
    }),
  );
  await fs.writeFile(
    path.join(topicDir, "usage.jsonl"),
    `${JSON.stringify({ turn: 1, agent: "claude", model: "group/deepseek1214[1m]", input_tokens: 100, output_tokens: 50, cost_usd: 0.01 })}\n`,
  );

  const dirMtimeBefore = (await fs.stat(topicDir)).mtimeMs;
  const store = new PeerStore({ peerHome, watch: false });
  const initialOverview = await store.getOverview();
  const initialTopic = initialOverview.topics[0];
  assert.equal(initialTopic.displayTitle, "Peer Dashboard 重构");
  assert.equal(initialTopic.summarySource, "heuristic");
  assert.equal(initialTopic.summaryStale, true);
  assert.equal(initialTopic.model, "group/deepseek1214[1m]");

  const calls = [];
  let notified = 0;
  const summarizer = new TopicSummarizer({
    peerHome,
    store,
    env: { MAGPIE_API_KEY: "test-key" },
    onSummarized: () => {
      notified += 1;
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body.model);
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "Peer Dashboard 重构与交付",
                  digest: "完成单抽屉无极路由重构并推送 6f00b21。",
                }),
              },
            },
          ],
        }),
      };
    },
  });

  summarizer.enqueue(["claude-20261222-153334"]);
  await new Promise((r) => setTimeout(r, 120));

  assert.deepEqual(calls, ["group/deepseek1214[1m]"]);
  assert.equal(notified, 1);
  // Topic directory mtime was NEVER mutated by writing cache/summaries/<topic>.json
  assert.equal((await fs.stat(topicDir)).mtimeMs, dirMtimeBefore);

  const cached = await readCachedAiSummary(peerHome, "claude-20261222-153334");
  assert.equal(cached?.title, "Peer Dashboard 重构与交付");

  // Re-reading overview picks up fresh AI summary and marks summaryStale=false
  const afterOverview = await store.getOverview();
  const afterTopic = afterOverview.topics[0];
  assert.equal(afterTopic.displayTitle, "Peer Dashboard 重构与交付");
  assert.equal(afterTopic.displaySummary, "完成单抽屉无极路由重构并推送 6f00b21。");
  assert.equal(afterTopic.summarySource, "ai");
  assert.equal(afterTopic.summaryStale, false);

  // Enqueueing again with unchanged fingerprint does NOT re-call LLM
  summarizer.enqueue(["claude-20261222-153334"]);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls.length, 1);

  // Updating topic content invalidates fingerprint -> summaryStale=true -> re-summarizes cleanly
  await new Promise((r) => setTimeout(r, 20));
  await fs.writeFile(
    path.join(topicDir, "state.json"),
    JSON.stringify({
      goal: "建立本轮 Peer Dashboard 重构的协作主话题锚点。",
      summary: "已新增 AI 话题总结引擎并推送。",
    }),
  );
  const staleOverview = await store.getOverview();
  assert.equal(staleOverview.topics[0].summaryStale, true);

  summarizer.enqueue(["claude-20261222-153334"]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(calls.length, 2);

  summarizer.close();
  await fs.rm(peerHome, { recursive: true, force: true });
});

test("PeerStore extracts Layer 0 fallback from transcript.md or task for legacy topics without state.json", async () => {
  const peerHome = await fs.mkdtemp(path.join(os.tmpdir(), "peer-legacy-"));
  const t1 = path.join(peerHome, "topics", "codex-20261201-090000");
  await fs.mkdir(t1, { recursive: true });
  await fs.writeFile(path.join(t1, "meta"), "agent=codex\ncwd=/work/demo\n");
  await fs.writeFile(
    path.join(t1, "transcript.md"),
    "## 2026-12-01 09:00 · user → codex\n\n> 任务：排查 Redis 连接池泄漏并补单测。\n\n## 2026-12-01 09:05 · codex\n\n> 已修复\n",
  );

  const t2 = path.join(peerHome, "topics", "claude-20261201-091000.b1-audit");
  await fs.mkdir(t2, { recursive: true });
  await fs.writeFile(path.join(t2, "meta"), "agent=claude\ncwd=/work/demo\n");
  await fs.writeFile(
    path.join(t2, "task"),
    "[并行分支] 你在一个新会话里接手主话题 claude-20261201-091000 分出的一个子任务。审查网关超时配置并给出修复建议。",
  );

  const store = new PeerStore({ peerHome, watch: false });
  const overview = await store.getOverview();
  const byName = new Map(overview.topics.map((item) => [item.name, item]));
  assert.equal(
    byName.get("codex-20261201-090000")?.displayTitle,
    "排查 Redis 连接池泄漏并补单测",
  );
  assert.equal(
    byName.get("claude-20261201-091000.b1-audit")?.displayTitle,
    "审查网关超时配置并给出修复建议",
  );

  await fs.rm(peerHome, { recursive: true, force: true });
});

test("TopicSummarizer handles errors with cooldown, allows force retry, and caps concurrency", async () => {
  const peerHome = await fs.mkdtemp(path.join(os.tmpdir(), "peer-conc-"));
  for (const name of ["topic-a", "topic-b", "topic-c", "topic-d", "topic-e"]) {
    const dir = path.join(peerHome, "topics", name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "meta"), "agent=claude\ncwd=/work/app\n");
    await fs.writeFile(
      path.join(dir, "state.json"),
      JSON.stringify({ goal: `任务：处理 ${name}` }),
    );
  }

  const store = new PeerStore({ peerHome, watch: false });
  let inFlight = 0;
  let maxInFlight = 0;
  let failTopicA = true;
  let topicAAttempts = 0;

  const summarizer = new TopicSummarizer({
    peerHome,
    store,
    concurrency: 2,
    cooldownMs: 30_000,
    env: { MAGPIE_API_KEY: "test-key" },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const isA = body.messages[1].content.includes("topic-a");
      if (isA) topicAAttempts += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      if (isA && failTopicA) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: isA ? "A 重试成功" : "并行测试任务",
                  digest: "已完成摘要生成",
                }),
              },
            },
          ],
        }),
      };
    },
  });

  // Duplicate entries in batch are deduped; max concurrency must stay <= 2
  const queued = summarizer.enqueue([
    "topic-a",
    "topic-a",
    "topic-b",
    "topic-c",
    "topic-d",
    "topic-e",
  ]);
  assert.equal(queued.length, 5);
  await new Promise((r) => setTimeout(r, 220));
  assert.ok(maxInFlight <= 2, `expected maxInFlight <= 2, got ${maxInFlight}`);
  assert.equal(topicAAttempts, 1);

  // Cooldown blocks normal re-enqueue of failed topic-a
  assert.deepEqual(summarizer.enqueue(["topic-a"]), []);

  // force=true bypasses cooldown and succeeds once upstream recovers
  failTopicA = false;
  assert.deepEqual(summarizer.enqueue(["topic-a"], { force: true }), ["topic-a"]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(topicAAttempts, 2);
  const cachedA = await readCachedAiSummary(peerHome, "topic-a");
  assert.equal(cachedA?.title, "A 重试成功");

  summarizer.close();
  await fs.rm(peerHome, { recursive: true, force: true });
});
