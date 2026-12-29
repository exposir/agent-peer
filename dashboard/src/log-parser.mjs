// [INPUT]: 无外部依赖，内置 Claude/Codex/OpenCode/Dst/Pi/Qoder/Agy 多协议流式事件解析状态机
// [OUTPUT]: 导出 IncrementalLogParser、detectAgent（含 agy-cli/antigravity/claude-code 等别名）、completePrefixLength 与 parseLogChunk 原始日志结构化解析器（覆盖 agy stream-json init/step_update/result）
// [POS]: dashboard/src 的异构 Agent 原始日志归一化层，将 NDJSON 与纯文本统一映射为 RawEvent 序列
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

const MAX_DETAIL_CHARS = 20_000;

const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const ERROR_LINE_RE =
  /(?:^|\b)(?:error|failed|failure|exception|timed?\s*out|e(?:perm|connreset)|usage limit|rate limit|quota|too many requests|\b429\b|insufficient credit|no api key|operation aborted)/i;

const AGENT_ALIASES = new Map([
  ["codex-cli", "codex"],
  ["qodercli", "qoder"],
  ["oc", "opencode"],
  ["dsh", "dst"],
  ["dsh-tui", "dst"],
  ["agy-cli", "agy"],
  ["antigravity", "agy"],
  ["claude-code", "claude"],
  ["claudecode", "claude"],
]);

export const NDJSON_AGENTS = new Set([
  "claude",
  "codex",
  "dst",
  "opencode",
  "pi",
  "agy",
]);

export function detectAgent(fileName = "") {
  const match = String(fileName).match(/^\d+-([^.]+)(?:\.|$)/);
  const raw = match?.[1] || "";
  return AGENT_ALIASES.get(raw) || raw || "unknown";
}

export function completePrefixLength(chunk) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? "");
  const lastNewline = buffer.lastIndexOf(0x0a);
  return lastNewline < 0 ? 0 : lastNewline + 1;
}

function stripAnsi(value) {
  return String(value ?? "").replace(ANSI_RE, "").replace(/\r$/, "");
}

function clip(value, max = MAX_DETAIL_CHARS) {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (text.length <= max) return text;
  const marker = `\n... [${text.length - max} chars omitted] ...\n`;
  const side = Math.max(0, Math.floor((max - marker.length) / 2));
  return `${text.slice(0, side)}${marker}${text.slice(-side)}`;
}

function stringify(value) {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function oneLine(value, max = 160) {
  const text = stripAnsi(stringify(value)).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}...` : text;
}

function event(kind, title, detail = "") {
  return {
    kind,
    title: oneLine(title || kind, 160),
    detail: clip(stripAnsi(detail)),
  };
}

function plainLineEvent(line) {
  if (ERROR_LINE_RE.test(line)) return event("error", "log error", line);
  return event("raw", "log", line);
}

function usageDetail(usage) {
  if (!usage || typeof usage !== "object") return stringify(usage);
  const fields = [
    ["input", usage.input_tokens],
    ["cached", usage.cached_input_tokens ?? usage.cache_read_tokens],
    ["cache_write", usage.cache_write_input_tokens ?? usage.cache_write_tokens],
    ["output", usage.output_tokens],
    ["reasoning", usage.reasoning_output_tokens ?? usage.thinking_tokens],
  ].filter(([, value]) => value !== undefined && value !== null);
  return fields.length
    ? fields.map(([key, value]) => `${key}=${value}`).join(" ")
    : stringify(usage);
}

function parseCodexItem(phase, item) {
  if (!item || typeof item !== "object") return [];
  const type = item.type || item.item_type || "item";
  const started = phase === "started";

  if (type === "reasoning") {
    return started ? [] : [event("thinking", "thinking", item.text || item.summary || "")];
  }

  if (type === "agent_message" || type === "assistant_message") {
    return started ? [] : [event("text", "assistant", item.text || item.message || "")];
  }

  if (type === "error") {
    return [event("error", "error", item.message || item.error || stringify(item))];
  }

  if (type === "command_execution" || type === "command") {
    if (started) {
      return [event("tool_use", item.command || "command", item.command || "")];
    }
    const status = item.status ? `status=${item.status}` : "";
    const exit = item.exit_code !== undefined && item.exit_code !== null
      ? `exit=${item.exit_code}`
      : "";
    const output = item.aggregated_output ?? item.output ?? "";
    return [
      event(
        "tool_result",
        "command result",
        [status, exit].filter(Boolean).join(" ") + (output ? `\n${output}` : ""),
      ),
    ];
  }

  if (type === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const detail = changes
      .map((change) => `${change.kind || "change"} ${change.path || "?"}`)
      .join("\n");
    return [
      event(
        started ? "tool_use" : "tool_result",
        started ? "file changes" : "file changes applied",
        detail || stringify(item),
      ),
    ];
  }

  if (type === "mcp_tool_call" || type === "web_search") {
    const name =
      type === "web_search"
        ? item.query || item.action?.query || "web search"
        : [item.server, item.tool].filter(Boolean).join(".") || "mcp tool";
    const payload = item.arguments ?? item.action ?? item.result ?? item;
    if (started) return [event("tool_use", name, stringify(payload))];
    return [event("tool_result", `${name} result`, stringify(payload))];
  }

  if (!started) {
    const text = item.text || item.message || item.output;
    if (text) return [event("raw", type, stringify(text))];
  }
  return [];
}

function parseCodex(payload) {
  const type = payload.type;
  if (type === "thread.started") {
    return [event("session", "session started", String(payload.thread_id || ""))];
  }
  if (type === "turn.started") return [event("status", "turn started", "")];
  if (type === "turn.completed") {
    return [
      event("usage", "turn completed", usageDetail(payload.usage)),
    ];
  }
  if (type === "turn.failed") {
    const error = payload.error;
    return [
      event("error", "turn failed", error?.message || stringify(error || payload)),
    ];
  }
  if (type === "error") {
    return [event("error", "error", payload.message || payload.error || stringify(payload))];
  }
  if (type === "item.started" || type === "item.completed") {
    return parseCodexItem(type.slice(5), payload.item);
  }
  if (payload.message && typeof payload.message === "string") {
    return [event(ERROR_LINE_RE.test(payload.message) ? "error" : "raw", type || "event", payload.message)];
  }
  return [event("raw", type || "event", stringify(payload))];
}

function opencodeToolEvents(part) {
  const state = part.state || {};
  const toolName = part.tool || state.title || "tool";
  const input = state.input ?? part.input ?? {};
  const output = state.output ?? part.output ?? "";
  const events = [event("tool_use", toolName, stringify(input))];
  if (state.status === "error") {
    events.push(event("error", `${toolName} failed`, stringify(state.error || output)));
  } else if (output) {
    events.push(event("tool_result", `${toolName} result`, stringify(output)));
  }
  return events;
}

function parseOpencode(payload) {
  const type = payload.type;
  const part = payload.part || {};
  if (type === "tool_use" || part.type === "tool") return opencodeToolEvents(part);
  if (type === "text") {
    return [event("text", "assistant", part.text || payload.text || "")];
  }
  if (type === "reasoning" || part.type === "reasoning") {
    return [event("thinking", "thinking", part.text || payload.text || "")];
  }
  if (type === "error") {
    return [event("error", "error", payload.error?.message || stringify(payload.error || payload))];
  }
  if (type === "step_finish") {
    const detail = usageDetail({
      input_tokens: part.tokens?.input,
      cached_input_tokens: part.tokens?.cache?.read,
      cache_write_input_tokens: part.tokens?.cache?.write,
      output_tokens: part.tokens?.output,
      reasoning_output_tokens: part.tokens?.reasoning,
    });
    if (detail) return [event("usage", "step finished", detail)];
    return [];
  }
  if (type === "step_start") return [];
  return [event("raw", type || "event", stringify(payload))];
}

function piContentEvents(content) {
  if (!Array.isArray(content)) {
    return typeof content === "string" && content
      ? [event("text", "assistant", content)]
      : [];
  }
  const events = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && block.text) {
      events.push(event("text", "assistant", block.text));
    } else if (block.type === "thinking" && block.text) {
      events.push(event("thinking", "thinking", block.text));
    } else {
      events.push(event("raw", block.type || "content", stringify(block)));
    }
  }
  return events;
}

function parsePi(payload) {
  const type = payload.type;
  if (type === "session") {
    return [event("session", "session started", String(payload.id || payload.sessionId || ""))];
  }
  if (type === "message_end") {
    const message = payload.message || {};
    if (message.role && message.role !== "assistant") return [];
    const events = piContentEvents(message.content);
    if (message.usage) {
      events.push(event("usage", "message usage", usageDetail(message.usage)));
    }
    return events;
  }
  if (type === "tool_execution_start") {
    return [
      event(
        "tool_use",
        payload.toolName || payload.name || "tool",
        stringify(payload.args ?? payload.input ?? payload),
      ),
    ];
  }
  if (type === "tool_execution_end") {
    const kind = payload.isError ? "error" : "tool_result";
    return [
      event(
        kind,
        `${payload.toolName || payload.name || "tool"} result`,
        stringify(payload.result ?? payload.output ?? payload.error ?? payload),
      ),
    ];
  }
  if (type === "error" || type === "agent_error") {
    return [event("error", "error", payload.error?.message || payload.message || stringify(payload))];
  }
  if (type === "agent_start" || type === "turn_start") {
    return [event("status", type.replaceAll("_", " "), "")];
  }
  if (type === "agent_end" || type === "turn_end") {
    return [event("status", type.replaceAll("_", " "), "")];
  }
  return [event("raw", type || "event", stringify(payload))];
}

function parseDst(payload) {
  const type = payload.type;
  if (payload.error) {
    return [event("error", "error", payload.error?.message || stringify(payload.error))];
  }
  if (type === "error") {
    return [event("error", "error", payload.message || stringify(payload))];
  }
  if (type === "text") {
    return [event("text", "assistant", payload.text || "")];
  }
  if (type === "final") {
    const reason = payload.reason || {};
    if (reason.kind === "error") {
      return [event("error", "turn failed", reason.error?.message || stringify(reason.error || reason))];
    }
    if (payload.text) return [event("text", "final answer", payload.text)];
    return [event("status", "turn completed", stringify(reason))];
  }
  if (payload.sessionId && !payload.text) {
    return [event("session", "session", String(payload.sessionId))];
  }
  return [event("raw", type || "event", stringify(payload))];
}

function parseClaude(payload) {
  const type = payload.type;
  if (type === "system") {
    const subtype = payload.subtype || "";
    if (subtype === "init") {
      return [
        event(
          "session",
          "session started",
          [payload.model, payload.session_id].filter(Boolean).join(" · "),
        ),
      ];
    }
    if (
      subtype === "hook_started" ||
      subtype === "hook_response" ||
      subtype === "thinking_tokens"
    ) {
      return [];
    }
    return [event("status", subtype || "system", stringify(payload))];
  }

  if (type === "assistant") {
    const content = payload.message?.content;
    if (!Array.isArray(content)) return [];
    const events = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "thinking") {
        const text = block.thinking || block.text || "";
        if (text) events.push(event("thinking", "thinking", text));
      } else if (block.type === "tool_use") {
        const name = block.name || "tool";
        events.push(event("tool_use", name, stringify(block.input ?? block)));
      } else if (block.type === "text" && block.text) {
        events.push(event("text", "assistant", block.text));
      }
    }
    return events;
  }

  if (type === "user") {
    const content = payload.message?.content;
    if (!Array.isArray(content)) return [];
    const events = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_result") {
        const isErr = Boolean(block.is_error);
        const body =
          typeof block.content === "string"
            ? block.content
            : stringify(block.content ?? "");
        events.push(
          event(isErr ? "error" : "tool_result", isErr ? "tool error" : "tool result", body),
        );
      }
    }
    return events;
  }

  if (type === "result") {
    if (payload.is_error) {
      return [
        event(
          "error",
          "turn failed",
          payload.result || payload.error?.message || stringify(payload.error || payload),
        ),
      ];
    }
    const cost =
      typeof payload.total_cost_usd === "number" && Number.isFinite(payload.total_cost_usd)
        ? `cost=$${payload.total_cost_usd.toFixed(4)}`
        : "";
    const detail = [usageDetail(payload.usage), cost].filter(Boolean).join(" ");
    return [event("usage", "turn completed", detail)];
  }

  if (type === "error") {
    return [
      event("error", "error", payload.error?.message || payload.message || stringify(payload)),
    ];
  }

  return [event("raw", type || "event", stringify(payload))];
}

function parseAgyTool(step, state) {
  const toolInfo = step.tool_info || {};
  const name = step.tool_name || toolInfo.name || "tool";
  if (state === "ACTIVE") {
    return [event("tool_use", name, oneLine(step.arguments ?? toolInfo.parameters ?? toolInfo, 400))];
  }
  if (state !== "DONE" && state !== "ERROR") return [];
  const duration =
    typeof step.duration_seconds === "number"
      ? `duration=${step.duration_seconds.toFixed(2)}s`
      : "";
  const errText = step.error ? oneLine(step.error?.message || step.error, 300) : "";
  const output = toolInfo.output ?? step.output ?? "";
  const detail = [name, duration, errText, output ? oneLine(output, 500) : ""]
    .filter(Boolean)
    .join(" ");
  if (state === "ERROR") return [event("error", `${name} failed`, detail)];
  return [event("tool_result", `${name} result`, detail)];
}

function parseAgy(payload) {
  const type = payload.event;
  if (type === "init") {
    const init = payload.init || {};
    const cid = payload.conversation_id || init.conversation_id || "";
    return [event("session", "session init", [init.model, cid].filter(Boolean).join(" · "))];
  }
  if (type === "step_update") {
    const step =
      payload.step_update && typeof payload.step_update === "object"
        ? payload.step_update
        : payload;
    const stepType = step.step_type;
    if (stepType === "user_input") return [];
    const state = step.state;
    const events = [];
    if (stepType === "tool") {
      events.push(...parseAgyTool(step, state));
    } else if (stepType === "thinking" || typeof step.thought_delta === "string") {
      const text = step.thought_delta ?? step.text ?? step.thinking ?? "";
      if (typeof text === "string" && text.trim()) {
        events.push(event("thinking", "thinking", text));
      }
    } else if (stepType === "agent_response") {
      if (typeof step.text_delta === "string" && step.text_delta.trim()) {
        events.push(event("text", "assistant", step.text_delta));
      }
      if (state === "DONE" && step.usage) {
        events.push(event("usage", "step completed", usageDetail(step.usage)));
      }
    }
    if (step.error && !events.some((item) => item.kind === "error")) {
      events.push(event("error", "error", step.error?.message || stringify(step.error)));
    }
    return events;
  }
  if (type === "result") {
    const result =
      payload.result && typeof payload.result === "object" ? payload.result : payload;
    if (result.status === "SUCCESS" && !result.error) {
      const duration =
        typeof result.duration_seconds === "number"
          ? `duration=${result.duration_seconds.toFixed(2)}s`
          : "";
      const detail = [usageDetail(result.usage), duration].filter(Boolean).join(" ");
      return [event("status", "result", detail)];
    }
    return [
      event(
        "error",
        "result failed",
        result.error?.message || result.error || result.response || stringify(result),
      ),
    ];
  }
  if (payload.error) {
    return [event("error", "error", payload.error?.message || stringify(payload.error))];
  }
  return [event("raw", type || "event", stringify(payload))];
}

function parseNdjsonPayload(agent, payload) {
  if (agent === "claude") return parseClaude(payload);
  if (agent === "codex") return parseCodex(payload);
  if (agent === "opencode") return parseOpencode(payload);
  if (agent === "pi") return parsePi(payload);
  if (agent === "dst") return parseDst(payload);
  if (agent === "agy") return parseAgy(payload);

  if (payload.type === "error") {
    return [event("error", "error", payload.message || payload.error || stringify(payload))];
  }
  if (payload.type && payload.text) return [event("text", payload.type, payload.text)];
  return [event("raw", payload.type || "event", stringify(payload))];
}

function parseLine(line, agent) {
  if (
    agent === "claude" &&
    line.startsWith("[claude-code:unrecognized_model]")
  ) {
    return [];
  }
  if (agent === "qoder" || !NDJSON_AGENTS.has(agent)) {
    if (agent === "qoder") {
      if (ERROR_LINE_RE.test(line)) return [event("error", "qoder error", line)];
      return [event("text", "qoder", line)];
    }
    return [plainLineEvent(line)];
  }

  let payload;
  try {
    payload = JSON.parse(line);
  } catch {
    return [plainLineEvent(line)];
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return [event("raw", "log line", line)];
  }
  return parseNdjsonPayload(agent, payload);
}

function parseLines(text, agent, seqStart) {
  const events = [];
  let seq = seqStart;
  const lines = String(text).split(/\r?\n/);
  for (const original of lines) {
    const line = stripAnsi(original);
    if (!line.trim()) continue;
    for (const parsed of parseLine(line, agent)) {
      events.push({ seq, ...parsed });
      seq += 1;
    }
  }
  return { events, nextSeq: seq };
}

export function parseLogText(text, options = {}) {
  const agent = options.agent || "unknown";
  const seqStart = Number.isInteger(options.seqStart) ? options.seqStart : 1;
  return parseLines(text, agent, seqStart).events;
}

export function parseCompleteBuffer(chunk, options = {}) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? "");
  const byteLength = completePrefixLength(buffer);
  const rawChunk = buffer.subarray(0, byteLength).toString("utf8");
  const parsed = parseLines(
    rawChunk,
    options.agent || "unknown",
    Number.isInteger(options.seqStart) ? options.seqStart : 1,
  );
  return {
    events: parsed.events,
    rawChunk,
    nextOffset: (options.offset || 0) + byteLength,
    remainderBytes: buffer.length - byteLength,
    nextSeq: parsed.nextSeq,
  };
}

export class IncrementalLogParser {
  constructor(options = {}) {
    this.agent = options.agent || "unknown";
    this.file = options.file || "";
    this.offset = Number.isInteger(options.offset) ? options.offset : 0;
    this.nextSeq = Number.isInteger(options.seqStart) ? options.seqStart : 1;
    this.remainder = Buffer.alloc(0);
  }

  push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk ?? "");
    const combined = this.remainder.length
      ? Buffer.concat([this.remainder, incoming])
      : incoming;
    const completeBytes = completePrefixLength(combined);
    const fromOffset = this.offset;

    if (completeBytes === 0) {
      this.remainder = Buffer.from(combined);
      return {
        file: this.file,
        fromOffset,
        nextOffset: fromOffset,
        events: [],
        rawChunk: "",
        remainderBytes: this.remainder.length,
      };
    }

    const complete = combined.subarray(0, completeBytes);
    this.remainder = Buffer.from(combined.subarray(completeBytes));
    const rawChunk = complete.toString("utf8");
    const parsed = parseLines(rawChunk, this.agent, this.nextSeq);
    this.offset = fromOffset + completeBytes;
    this.nextSeq = parsed.nextSeq;

    return {
      file: this.file,
      fromOffset,
      nextOffset: this.offset,
      events: parsed.events,
      rawChunk,
      remainderBytes: this.remainder.length,
    };
  }
}
