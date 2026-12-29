// [INPUT]: 依赖 node:fs/promises、本地 Magpie 网关接口、./store-parsers.mjs 的 Ensemble 托管话题判定与话题 meta/task/transcript/state 文件
// [OUTPUT]: 导出 TopicSummarizer、extractFallbackSummary、buildSummaryFingerprint、isDirectAntigravityModel 与缓存文件读写辅助（摘要队列排除 Ensemble 托管话题，agy 直连模型回退到 Magpie 可用模型）
// [POS]: dashboard/src 的话题双层语义摘要引擎，提供零延迟本地规则兜底摘要与后台指纹驱动的 AI 标题/摘要生成
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isEnsembleManagedTopicName } from "./store-parsers.mjs";

const DEFAULT_MAGPIE_BASE_URL = "http://127.0.0.1:3426";
const DEFAULT_CLAUDE_MODEL = "group/deepseek1214[1m]";
const DEFAULT_KEYS_FILE = path.join(
  os.homedir(),
  "OrbStack",
  "docker",
  "volumes",
  "magpie-claude-config",
  "magpie",
  "caller-keys.json",
);
const SUMMARY_SCHEMA_VERSION = 1;
const NOISE_ONLY_RE =
  /^(?:ANCHOR_READY|READY|OK|DONE|收到|已收到|好的|确认|继续|👍|✓|\.+|第\s*\d+\/\d+\s*号独立成员[。.\s]*)$/i;

function cleanMarkdown(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateText(text, maxLen) {
  const s = String(text || "").trim();
  if (!s) return "";
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function stripBoilerplate(raw) {
  let s = cleanMarkdown(raw);
  if (!s) return "";

  // Extract core subject from anchor prompts like:
  // "建立本轮 Peer Dashboard 重构的协作主话题锚点。请仅回复..."
  // "建立 2026-12-22 今日新闻 3 路并行检索的主话题锚点。请仅回复..."
  const anchorMatch = s.match(
    /建立(?:本轮)?\s*(.+?)\s*的(?:协作)?主话题锚点/,
  );
  if (anchorMatch && anchorMatch[1]) {
    return anchorMatch[1].trim();
  }

  // Strip parallel branch wrapper boilerplate
  s = s.replace(
    /^\[并行分支\]\s*你在一个新会话里接手主话题\s+\S+\s+分出的一个子任务[；;，,。.]*(?:如需查看其他并行成员进展[^。]*[。.]*)?/u,
    "",
  );
  // Strip common prompt prefaces
  s = s.replace(/^Linus\s*的任务(?:（[^）]*）|\([^)]*\))?[：:]\s*/i, "");
  s = s.replace(/^(?:本次)?(?:任务|目标|需求|请帮我|请你|请按|请检索|请)[：:\s]*/u, "");
  s = s.replace(/^Linus[，,：:\s]+/i, "");
  s = s.replace(/^[「【\[]\s*([^」】\]]+)\s*[」】\]]\s*/u, "$1 ");
  return s.trim();
}

function firstSentence(text, maxLen = 42) {
  const cleaned = stripBoilerplate(text);
  if (!cleaned || NOISE_ONLY_RE.test(cleaned)) return "";
  const split = cleaned.split(/[。！？\n；;]/)[0]?.trim() || cleaned;
  return truncateText(split, maxLen);
}

function extractBranchHint(name) {
  const dot = String(name || "").indexOf(".");
  if (dot <= 0 || dot >= name.length - 1) return "";
  const suffix = name.slice(dot + 1).replace(/^b\d+-/i, "");
  return suffix.replace(/[-_]+/g, " ").trim();
}

export function extractFallbackSummary({
  name = "",
  repoName = "",
  goal = "",
  stateSummary = "",
  taskText = "",
  transcriptHead = "",
  branches = [],
} = {}) {
  let rawPrompt = taskText || goal || "";
  if (!rawPrompt && transcriptHead) {
    // Parse first blockquote prompt from transcript.md head
    const lines = String(transcriptHead).split(/\r?\n/);
    const promptLines = [];
    let inFirstTurn = false;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        if (inFirstTurn) break;
        inFirstTurn = true;
        continue;
      }
      if (inFirstTurn && line.startsWith(">")) {
        const content = line.replace(/^>\s?/, "").trim();
        if (content && !content.startsWith("## 源话题")) {
          promptLines.push(content);
        }
      }
    }
    rawPrompt = promptLines.join(" ");
  }

  let title = firstSentence(rawPrompt, 36);
  if (!title) {
    const branchHint = extractBranchHint(name);
    if (branchHint) {
      title = repoName ? `${repoName} · ${branchHint}` : branchHint;
    }
  }

  let digest = "";
  const cleanedOutcome = stripBoilerplate(stateSummary);
  if (cleanedOutcome && !NOISE_ONLY_RE.test(cleanedOutcome)) {
    digest = truncateText(cleanedOutcome, 64);
  } else if (branches.length > 0) {
    const shortBranches = branches
      .slice(0, 3)
      .map((b) => extractBranchHint(b) || b)
      .join(" / ");
    digest = `${branches.length} 路并行分支：${shortBranches}${branches.length > 3 ? " 等" : ""}`;
  } else if (rawPrompt) {
    const cleanedPrompt = stripBoilerplate(rawPrompt);
    if (cleanedPrompt.length > title.length + 6) {
      digest = truncateText(cleanedPrompt, 64);
    }
  }

  if (title && digest && digest === title) {
    digest = "";
  }

  return {
    title: title || null,
    digest: digest || null,
    source: title || digest ? "heuristic" : null,
  };
}

export function normalizeModelForMagpie(model) {
  const trimmed = String(model || "").trim();
  if (!trimmed) return null;
  // Strip peer effort suffixes like "#max", "#high", "#medium", "#low"
  return trimmed.replace(/#[a-z0-9_-]+$/i, "").trim() || null;
}

// Antigravity direct models (agy CLI) are not served by local Magpie.
export function isDirectAntigravityModel(model) {
  const normalized = normalizeModelForMagpie(model);
  if (!normalized) return false;
  return /^(?:gemini-(?:4-(?:neon|carbon)|helium|hydrogen))(?:$|[-_.:/])/i.test(
    normalized,
  );
}

export function resolveAgentModel({
  agent = null,
  topicModel = null,
  peerConfig = {},
  env = process.env,
} = {}) {
  const lowerAgent = String(agent || "").toLowerCase();
  const fromTopic = normalizeModelForMagpie(topicModel);
  const magpieFallback = () =>
    normalizeModelForMagpie(env.CLAUDE_MAGPIE_MODEL) ||
    normalizeModelForMagpie(peerConfig.claude_model) ||
    normalizeModelForMagpie(peerConfig.codex_model) ||
    DEFAULT_CLAUDE_MODEL;

  if (
    lowerAgent === "agy" ||
    lowerAgent === "agy-cli" ||
    lowerAgent === "antigravity"
  ) {
    return magpieFallback();
  }
  if (fromTopic) {
    if (!isDirectAntigravityModel(fromTopic)) return fromTopic;
    return magpieFallback();
  }

  if (lowerAgent === "codex") {
    const codexModel = normalizeModelForMagpie(
      peerConfig.codex_model || env.PEER_CODEX_MODEL,
    );
    if (codexModel && !isDirectAntigravityModel(codexModel)) return codexModel;
  }
  if (lowerAgent === "claude") {
    return (
      normalizeModelForMagpie(peerConfig.claude_model) ||
      normalizeModelForMagpie(env.PEER_CLAUDE_MODEL) ||
      normalizeModelForMagpie(env.CLAUDE_MAGPIE_MODEL) ||
      DEFAULT_CLAUDE_MODEL
    );
  }
  return magpieFallback();
}

async function readHeadText(filePath, maxBytes = 2400) {
  let handle = null;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readTailText(filePath, maxBytes = 4096) {
  let handle = null;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size === 0) return "";
    handle = await fs.open(filePath, "r");
    const size = Math.min(stat.size, maxBytes);
    const offset = Math.max(0, stat.size - size);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, offset);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function readTopicPreviewHead(topicDir) {
  const taskText = await readHeadText(path.join(topicDir, "task"), 1600);
  if (taskText.trim()) return { taskText, transcriptHead: "" };
  const transcriptHead = await readHeadText(
    path.join(topicDir, "transcript.md"),
    2200,
  );
  return { taskText: "", transcriptHead };
}

export function parseAiSummaryResponse(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    const title = truncateText(cleanMarkdown(parsed?.title || ""), 28);
    const digest = truncateText(cleanMarkdown(parsed?.digest || ""), 72);
    if (!title) return null;
    return { title, digest: digest || null };
  } catch {
    return null;
  }
}

export function buildSummaryFingerprint({
  turns = 0,
  branchCount = 0,
  latestLogMtimeMs = 0,
  transcriptMtimeMs = 0,
  stateMtimeMs = 0,
  taskMtimeMs = 0,
} = {}) {
  return [
    `v${SUMMARY_SCHEMA_VERSION}`,
    `t${turns}`,
    `b${branchCount}`,
    `l${Math.floor(latestLogMtimeMs || 0)}`,
    `m${Math.floor(transcriptMtimeMs || 0)}`,
    `s${Math.floor(stateMtimeMs || 0)}`,
    `k${Math.floor(taskMtimeMs || 0)}`,
  ].join(":");
}

async function resolveMagpieApiKey(env = process.env) {
  const direct =
    env.PEER_DASHBOARD_SUMMARY_KEY ||
    env.MAGPIE_API_KEY ||
    env.MAGPIE_CLAUDE_KEY ||
    "";
  if (direct.trim()) return direct.trim();

  const keysFile = env.CLAUDE_MAGPIE_KEYS_FILE || DEFAULT_KEYS_FILE;
  try {
    const raw = await fs.readFile(keysFile, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.keys)
        ? parsed.keys
        : [];
    const preferred =
      list.find((entry) => entry?.name === "host-agents") || list[0];
    const key =
      preferred?.key ||
      preferred?.token ||
      preferred?.secret ||
      preferred?.api_key ||
      "";
    return typeof key === "string" && key.trim() ? key.trim() : null;
  } catch {
    return null;
  }
}

export function summaryCachePath(peerHome, topic) {
  return path.join(peerHome, "cache", "summaries", `${topic}.json`);
}

export async function readCachedAiSummary(peerHome, topic) {
  try {
    const raw = await fs.readFile(summaryCachePath(peerHome, topic), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.title !== "string" || !parsed.title.trim()) return null;
    return {
      version: Number(parsed.version) || 1,
      fingerprint: String(parsed.fingerprint || ""),
      title: parsed.title.trim(),
      digest:
        typeof parsed.digest === "string" && parsed.digest.trim()
          ? parsed.digest.trim()
          : null,
      model: typeof parsed.model === "string" ? parsed.model : null,
      generatedAt:
        typeof parsed.generatedAt === "string" ? parsed.generatedAt : null,
    };
  } catch {
    return null;
  }
}

async function writeCachedAiSummary(peerHome, topic, record) {
  const filePath = summaryCachePath(peerHome, topic);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, filePath);
}

export class TopicSummarizer {
  constructor(options = {}) {
    this.peerHome = options.peerHome;
    this.store = options.store;
    this.env = options.env || process.env;
    this.baseUrl = String(
      options.baseUrl ||
        this.env.PEER_DASHBOARD_SUMMARY_BASE_URL ||
        this.env.MAGPIE_BASE_URL ||
        this.env.CLAUDE_MAGPIE_BASE_URL ||
        DEFAULT_MAGPIE_BASE_URL,
    ).replace(/\/+$/, "");
    this.fetchImpl = options.fetch || globalThis.fetch;
    this.concurrency = Math.max(1, Number(options.concurrency) || 3);
    this.timeoutMs = Math.max(2000, Number(options.timeoutMs) || 18_000);
    this.cooldownMs = Math.max(1000, Number(options.cooldownMs) || 60_000);
    this.onSummarized = options.onSummarized || (() => {});
    this.enabled = options.enabled !== false;

    this._queue = [];
    this._queuedSet = new Set();
    this._inFlight = new Set();
    this._failedAt = new Map();
    this._closed = false;
    this._cachedKey = undefined;
  }

  close() {
    this._closed = true;
    this._queue.length = 0;
    this._queuedSet.clear();
  }

  enqueue(topics = [], { force = false } = {}) {
    if (!this.enabled || this._closed) return [];
    const accepted = [];
    const now = Date.now();
    for (const raw of topics) {
      const name = String(raw || "").trim();
      if (!name) continue;
      if (isEnsembleManagedTopicName(name)) continue;
      if (this._inFlight.has(name)) continue;
      if (!force) {
        if (this._queuedSet.has(name)) continue;
        const lastFail = this._failedAt.get(name);
        if (lastFail && now - lastFail < this.cooldownMs) continue;
      } else {
        this._failedAt.delete(name);
      }
      if (!this._queuedSet.has(name)) {
        this._queuedSet.add(name);
        this._queue.push({ name, force });
        accepted.push(name);
      }
    }
    this._pump();
    return accepted;
  }

  _pump() {
    if (this._closed) return;
    while (this._inFlight.size < this.concurrency && this._queue.length > 0) {
      const job = this._queue.shift();
      if (!job) break;
      this._queuedSet.delete(job.name);
      this._inFlight.add(job.name);
      void this._runJob(job).finally(() => {
        this._inFlight.delete(job.name);
        this._pump();
      });
    }
  }

  async _resolveKey() {
    if (this._cachedKey !== undefined) return this._cachedKey;
    const key = await resolveMagpieApiKey(this.env);
    this._cachedKey = key;
    return key;
  }

  async _buildContextPayload(topicName) {
    const overview = await this.store.getOverview();
    const summary = overview.topics.find((t) => t.name === topicName);
    if (!summary) return null;

    const topicDir = path.join(this.peerHome, "topics", topicName);
    const [taskText, transcriptHead, transcriptTail, boardHead] =
      await Promise.all([
        readHeadText(path.join(topicDir, "task"), 1200),
        readHeadText(path.join(topicDir, "transcript.md"), 1800),
        readTailText(path.join(topicDir, "transcript.md"), 2200),
        readHeadText(path.join(topicDir, "board.jsonl"), 1200),
      ]);

    if (
      !taskText.trim() &&
      !String(summary.goal || "").trim() &&
      !String(summary.summary || "").trim() &&
      !transcriptHead.trim() &&
      !boardHead.trim()
    ) {
      return null;
    }

    const lines = [
      `话题ID: ${summary.name}`,
      `Agent: ${summary.agent || "unknown"} | 仓库: ${summary.repoName || "unknown"} | 状态: ${summary.status} | 轮次: ${summary.turns}`,
    ];
    if (summary.parent) lines.push(`父话题: ${summary.parent}`);
    if (summary.branches?.length) {
      lines.push(`子分支(${summary.branches.length}): ${summary.branches.slice(0, 8).join(", ")}`);
    }
    if (taskText.trim()) {
      lines.push(`任务指令:\n${truncateText(cleanMarkdown(taskText), 500)}`);
    } else if (summary.goal) {
      lines.push(`初始目标:\n${truncateText(cleanMarkdown(summary.goal), 400)}`);
    }
    if (transcriptHead.trim()) {
      lines.push(`首轮记录节选:\n${truncateText(cleanMarkdown(transcriptHead), 600)}`);
    }
    if (transcriptTail.trim() && transcriptTail !== transcriptHead) {
      lines.push(`末轮记录节选:\n${truncateText(cleanMarkdown(transcriptTail), 700)}`);
    }
    if (summary.summary && !NOISE_ONLY_RE.test(summary.summary.trim())) {
      lines.push(`最新摘要:\n${truncateText(cleanMarkdown(summary.summary), 350)}`);
    }
    if (boardHead.trim()) {
      lines.push(`黑板记录节选:\n${truncateText(cleanMarkdown(boardHead), 400)}`);
    }

    const model = resolveAgentModel({
      agent: summary.agent,
      topicModel: summary.model,
      peerConfig: overview.config || {},
      env: this.env,
    });

    return {
      summary,
      model,
      prompt: lines.join("\n"),
    };
  }

  async _runJob({ name, force }) {
    try {
      const ctx = await this._buildContextPayload(name);
      if (!ctx) return;
      const fingerprint = ctx.summary.summaryFingerprint || "";

      if (!force && fingerprint) {
        const cached = await readCachedAiSummary(this.peerHome, name);
        if (cached && cached.fingerprint === fingerprint) {
          return;
        }
      }

      const apiKey = await this._resolveKey();
      if (!apiKey || typeof this.fetchImpl !== "function") {
        this._failedAt.set(name, Date.now());
        return;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();

      let response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: ctx.model,
            max_tokens: 140,
            temperature: 0.1,
            messages: [
              {
                role: "system",
                content:
                  "你是研发协作看板的精炼编辑。根据 agent 对话/任务片段，提炼给人一眼看懂的中文短标题和一句话进展摘要。硬要求：1) 只输出严格 JSON：{\"title\":\"...\",\"digest\":\"...\"}，不要 markdown 代码块或额外解释；2) title 为 8~20 字中文短语，说清核心事情（去掉日期/锚点/ANCHOR_READY/Linus 等客套）；3) digest ≤ 50 字，说清具体产出、改动或当前结论（若包含多轮不同任务则概括主线与最新动作）。",
              },
              {
                role: "user",
                content: ctx.prompt,
              },
            ],
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (!response.ok) {
        this._failedAt.set(name, Date.now());
        return;
      }

      const payload = await response.json();
      const content = payload?.choices?.[0]?.message?.content || "";
      const parsed = parseAiSummaryResponse(content);
      if (!parsed) {
        this._failedAt.set(name, Date.now());
        return;
      }

      await writeCachedAiSummary(this.peerHome, name, {
        version: SUMMARY_SCHEMA_VERSION,
        fingerprint,
        title: parsed.title,
        digest: parsed.digest,
        model: ctx.model,
        generatedAt: new Date().toISOString(),
      });

      this._failedAt.delete(name);
      this.onSummarized(name);
    } catch {
      this._failedAt.set(name, Date.now());
    }
  }
}
