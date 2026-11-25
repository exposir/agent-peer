import {
  EVENT_FILTERS,
  TOPIC_FILTERS,
  UNKNOWN_REPO,
  applyLogMessage,
  buildTopicForest,
  countForestNodes,
  createLogState,
  detailValue,
  displayValue,
  eventCategory,
  eventKindLabel,
  filterLogEvents,
  filterTopicForest,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  formatTopicIdentity,
  getDefaultTab,
  getPlanTone,
  getRepoOptions,
  getTopicStats,
  statusLabel,
  statusTone,
} from "./view-model.mjs";

const TABS = new Set(["transcript", "live", "plan", "ops"]);
const HEADER_REQUEST = "peer-dashboard";
const COLLAPSED_STORAGE_KEY = "peer-dashboard:collapsed";
const SELECTED_STORAGE_KEY = "peer-dashboard:selected-topic";

const elements = {
  connection: document.querySelector("#connection-state"),
  concurrency: document.querySelector("#concurrency"),
  locks: document.querySelector("#locks"),
  alerts: document.querySelector("#alerts"),
  alertCount: document.querySelector("#alert-count"),
  modelSummary: document.querySelector("#model-summary"),
  overviewTime: document.querySelector("#overview-time"),
  gcButton: document.querySelector("#gc-button"),
  topicSearch: document.querySelector("#topic-search"),
  statusFilters: document.querySelector("#status-filters"),
  repoFilter: document.querySelector("#repo-filter"),
  visibleCount: document.querySelector("#visible-count"),
  topicScroll: document.querySelector("#topic-scroll"),
  topicTree: document.querySelector("#topic-tree"),
  topicHeader: document.querySelector("#topic-header"),
  tabs: document.querySelector("#tabs"),
  tabPanel: document.querySelector("#tab-panel"),
  gcDialog: document.querySelector("#gc-dialog"),
  gcClose: document.querySelector("#gc-close"),
  gcDismiss: document.querySelector("#gc-dismiss"),
  gcConfirm: document.querySelector("#gc-confirm"),
  gcStatus: document.querySelector("#gc-status"),
  gcOutput: document.querySelector("#gc-output"),
  confirmDialog: document.querySelector("#confirm-dialog"),
  confirmTitle: document.querySelector("#confirm-title"),
  confirmBody: document.querySelector("#confirm-body"),
  confirmOk: document.querySelector("#confirm-ok"),
  confirmCancel: document.querySelector("#confirm-cancel"),
  confirmX: document.querySelector("#confirm-x"),
  toast: document.querySelector("#toast"),
};

const state = {
  overview: null,
  overviewTimestamp: Number.NEGATIVE_INFINITY,
  sseStatus: "reconnecting",
  overviewSource: null,
  overviewFetchController: null,
  selectedTopic: null,
  detail: null,
  detailLoading: false,
  detailError: null,
  detailController: null,
  detailRequestId: 0,
  tab: null,
  tabByTopic: new Map(),
  tabScroll: new Map(),
  filters: {
    query: "",
    status: "all",
    repo: "all",
  },
  repoSignature: "",
  collapsed: loadCollapsedTopics(),
  stream: {
    topic: null,
    file: null,
    key: null,
    source: null,
    status: "idle",
    error: null,
    log: createLogState(),
    mode: "timeline",
    filter: "all",
    autoScroll: true,
    resyncTimer: null,
  },
  gc: {
    controller: null,
    previewReady: false,
    busy: false,
  },
  confirmResolver: null,
  toastTimer: null,
};

const escapeMap = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => escapeMap[character]);
}

function safeStatus(value) {
  const status = String(value ?? "idle");
  return /^[a-z-]+$/.test(status) ? status : "idle";
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function numberValue(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function integerText(value, fallback = "—") {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed).toLocaleString() : fallback;
}

function stripAnsi(value) {
  return String(value ?? "").replace(
    // eslint-disable-next-line no-control-regex
    /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g,
    "",
  );
}

function safeSessionGet(key) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSessionSet(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Session storage is optional; dashboard state still works in-memory.
  }
}

function loadCollapsedTopics() {
  try {
    const parsed = JSON.parse(safeSessionGet(COLLAPSED_STORAGE_KEY) ?? "[]");
    return new Set(asArray(parsed).filter((name) => typeof name === "string"));
  } catch {
    return new Set();
  }
}

function persistCollapsedTopics() {
  safeSessionSet(COLLAPSED_STORAGE_KEY, JSON.stringify([...state.collapsed]));
}

function summaryTopics() {
  return asArray(state.overview?.topics);
}

function selectedSummary() {
  return summaryTopics().find((topic) => topic?.name === state.selectedTopic) ?? null;
}

function currentTopic() {
  return state.detail?.topic ?? selectedSummary();
}

function currentTabKey() {
  return `${state.selectedTopic ?? ""}:${state.tab ?? ""}`;
}

function hashTopic() {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  return params.get("topic");
}

function setTopicHash(topic, mode = "replace") {
  if (!topic) return;
  const nextHash = `#${new URLSearchParams({ topic }).toString()}`;
  if (location.hash === nextHash) return;
  const method = mode === "push" ? "pushState" : "replaceState";
  history[method](null, "", nextHash);
}

async function requestJson(url, options = {}) {
  const headers = {
    Accept: "application/json",
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...options.headers,
  };
  const response = await fetch(url, { ...options, headers });
  const contentType = response.headers.get("content-type") ?? "";
  let payload = null;
  if (contentType.includes("application/json")) {
    payload = await response.json();
  } else {
    const text = await response.text();
    payload = text ? { output: text } : null;
  }
  if (!response.ok) {
    const detail = payload?.error ?? payload?.message ?? payload?.output ?? response.statusText;
    throw new Error(`${response.status} ${detail}`.trim());
  }
  return payload;
}

function postJson(url, body, signal) {
  return requestJson(url, {
    method: "POST",
    headers: { "X-Requested-With": HEADER_REQUEST },
    body: JSON.stringify(body),
    signal,
  });
}

function setConnectionStatus(status) {
  state.sseStatus = status;
  const live = status === "live";
  elements.connection.className = `connection-state ${live ? "is-live" : "is-reconnecting"}`;
  elements.connection.innerHTML = `
    <span class="status-light" aria-hidden="true"></span>
    <span class="connection-label">${live ? "Live" : "Reconnecting"}</span>
  `;
}

function connectOverviewStream() {
  if (state.overviewSource) state.overviewSource.close();
  state.overviewSource = new EventSource("/api/stream");
  setConnectionStatus("reconnecting");

  state.overviewSource.addEventListener("open", () => {
    setConnectionStatus("live");
  });
  state.overviewSource.addEventListener("overview", (event) => {
    try {
      const overview = JSON.parse(event.data);
      acceptOverview(overview);
      setConnectionStatus("live");
    } catch (error) {
      showToast(`overview SSE 解析失败：${error.message}`, "error");
    }
  });
  state.overviewSource.addEventListener("error", () => {
    setConnectionStatus("reconnecting");
  });
}

async function fetchOverview() {
  state.overviewFetchController?.abort();
  state.overviewFetchController = new AbortController();
  try {
    const overview = await requestJson("/api/overview", {
      signal: state.overviewFetchController.signal,
    });
    acceptOverview(overview);
  } catch (error) {
    if (error.name === "AbortError") return;
    if (!state.overview) {
      renderBootFailure(error);
    }
  }
}

function acceptOverview(overview) {
  if (!overview || typeof overview !== "object" || !Array.isArray(overview.topics)) {
    showToast("overview 数据格式无效：缺少 topics 数组", "error");
    return;
  }
  const timestamp = Date.parse(overview.generatedAt);
  const generated = Number.isFinite(timestamp) ? timestamp : Date.now();
  if (generated < state.overviewTimestamp) return;

  state.overview = overview;
  state.overviewTimestamp = generated;
  renderTopbar();
  renderRepositoryOptions();
  renderTopicTree();

  if (state.selectedTopic && !summaryTopics().some((topic) => topic?.name === state.selectedTopic)) {
    clearSelection();
  }
  if (!state.selectedTopic && summaryTopics().length > 0) {
    openTopic(pickInitialTopic(), { historyMode: "replace" });
    return;
  }
  if (state.detail && state.selectedTopic) {
    const summary = selectedSummary();
    if (summary) {
      state.detail.topic = { ...state.detail.topic, ...summary };
      renderTopicHeader();
      renderTabs();
      if (state.tab === "ops") renderActiveTab({ preserveScroll: true });
    }
  } else {
    renderTopicHeader();
  }
}

function pickInitialTopic() {
  const known = new Set(summaryTopics().map((topic) => topic?.name).filter(Boolean));
  const fromHash = hashTopic();
  if (fromHash && known.has(fromHash)) return fromHash;

  const stored = safeSessionGet(SELECTED_STORAGE_KEY);
  if (stored && known.has(stored)) return stored;

  const currentNames = asArray(state.overview?.scopes).flatMap((scope) =>
    Object.values(scope?.current ?? {}),
  );
  const current = currentNames.find((name) => known.has(name));
  if (current) return current;

  const active = summaryTopics().find((topic) => ["running", "stalled"].includes(topic?.status));
  return active?.name ?? summaryTopics()[0]?.name ?? null;
}

function renderTopbar() {
  const topics = summaryTopics();
  const stats = getTopicStats(topics);
  const concurrency = state.overview?.concurrency ?? {};
  const running = numberValue(concurrency.running, stats.running + stats.stalled);
  const limit = concurrency.limit;
  elements.concurrency.textContent = `${running} / ${limit ?? "—"}`;
  elements.concurrency.title = "运行中与卡住的轮次计入并发占用";

  renderLocks(asArray(state.overview?.locks));
  const alerts = stats.stalled + stats.deadlocks;
  elements.alertCount.textContent = String(alerts);
  elements.alerts.classList.toggle("has-alerts", alerts > 0);
  elements.alerts.title = `${stats.stalled} 个卡住，${stats.deadlocks} 个死锁`;

  const config = state.overview?.config ?? {};
  const mainModel = displayValue(config.codex_model, "model 未配置");
  const fallbackModel = displayValue(config.codex_fallback_model, "fallback 未配置");
  elements.modelSummary.innerHTML = `
    <span class="model-main" title="${escapeHtml(mainModel)}">${escapeHtml(mainModel)}</span>
    <span class="model-arrow" aria-hidden="true">→</span>
    <span class="model-fallback" title="${escapeHtml(fallbackModel)}">${escapeHtml(fallbackModel)}</span>
  `;

  const generatedAt = state.overview?.generatedAt;
  elements.overviewTime.textContent = generatedAt
    ? `overview ${formatDateTime(generatedAt)}`
    : "overview 已连接";
  elements.overviewTime.title = displayValue(generatedAt, "无时间戳");
}

function renderLocks(locks) {
  if (locks.length === 0) {
    elements.locks.innerHTML = '<span class="muted-value">无独占锁</span>';
    return;
  }
  const chips = locks.map((lock) => {
    const topic = displayValue(lock?.topic, "未知持有者");
    const resource = displayValue(lock?.resource, "lock");
    const alive = lock?.alive !== false;
    const tag = lock?.topic ? "button" : "span";
    const common = `class="lock-chip ${alive ? "" : "is-stale"}" title="${escapeHtml(
      `${resource} · ${topic} · PID ${displayValue(lock?.pid, "—")}`,
    )}"`;
    const contents = `
      <span class="lock-resource">${escapeHtml(resource)}</span>
      <span class="lock-topic">${escapeHtml(topic)}</span>
    `;
    if (tag === "button") {
      return `<button type="button" ${common} data-select-topic="${escapeHtml(lock.topic)}">${contents}</button>`;
    }
    return `<span ${common}>${contents}</span>`;
  });
  elements.locks.innerHTML = chips.join("");
}

function renderFilterPills() {
  elements.statusFilters.innerHTML = TOPIC_FILTERS.map(
    (filter) => `
      <button
        type="button"
        class="filter-pill ${state.filters.status === filter.id ? "is-active" : ""}"
        data-topic-filter="${filter.id}"
        aria-pressed="${state.filters.status === filter.id}"
      >${filter.label}</button>
    `,
  ).join("");
}

function renderRepositoryOptions() {
  const options = getRepoOptions(summaryTopics());
  if (state.filters.repo !== "all" && !options.includes(state.filters.repo)) {
    state.filters.repo = "all";
  }
  const signature = options.join("\u0000");
  if (signature === state.repoSignature) {
    elements.repoFilter.value = state.filters.repo;
    return;
  }
  state.repoSignature = signature;
  elements.repoFilter.innerHTML = [
    '<option value="all">全部仓库</option>',
    ...options.map((repo) => {
      const label = repo === UNKNOWN_REPO ? "repo 未记录" : repo;
      return `<option value="${escapeHtml(repo)}">${escapeHtml(label)}</option>`;
    }),
  ].join("");
  elements.repoFilter.value = state.filters.repo;
}

function renderTopicTree() {
  const scrollTop = elements.topicScroll.scrollTop;
  const forest = buildTopicForest(summaryTopics());
  const filtered = filterTopicForest(forest, state.filters);
  const visibleTotal = countForestNodes(filtered);
  elements.visibleCount.textContent = `${visibleTotal} / ${summaryTopics().length} topics`;

  if (filtered.length === 0) {
    elements.topicTree.innerHTML = `
      <div class="tree-empty">
        <strong>${summaryTopics().length ? "没有匹配话题" : "没有可读话题"}</strong>
        <p>${summaryTopics().length
          ? "调整搜索词、状态或仓库筛选。"
          : "后端尚未返回 ~/.peer/topics 内容。"}</p>
      </div>
    `;
  } else {
    const forceExpanded =
      Boolean(state.filters.query.trim())
      || state.filters.status !== "all"
      || state.filters.repo !== "all";
    elements.topicTree.innerHTML = renderTopicBranch(filtered, forceExpanded, 0);
  }
  elements.topicScroll.scrollTop = scrollTop;
}

function renderTopicBranch(nodes, forceExpanded, depth) {
  return `<ul class="tree-list ${depth > 0 ? "tree-children" : ""}" role="group">
    ${nodes.map((node) => renderTopicNode(node, forceExpanded, depth)).join("")}
  </ul>`;
}

function renderTopicNode(node, forceExpanded, depth) {
  const name = String(node.name ?? "");
  const identity = formatTopicIdentity(node);
  const status = safeStatus(node.status);
  const active = state.selectedTopic === name;
  const hasChildren = asArray(node.children).length > 0;
  const expanded = forceExpanded || !state.collapsed.has(name);
  const runHint = topicRunHint(node);
  const fallbackCount = numberValue(node.quotaFallbackCount, 0);
  const metaMark = node.metaMissing
    ? '<span class="meta-missing" title="meta 缺失；首轮话题可能尚未落盘">∅</span>'
    : "";
  const twisty = hasChildren
    ? `<button
        class="tree-twisty"
        type="button"
        data-toggle-topic="${escapeHtml(name)}"
        aria-label="${expanded ? "折叠" : "展开"} ${escapeHtml(name)}"
        aria-expanded="${expanded}"
      ></button>`
    : '<span class="tree-twisty is-placeholder" aria-hidden="true"></span>';

  return `
    <li
      class="topic-node"
      role="treeitem"
      aria-selected="${active}"
      aria-expanded="${hasChildren ? expanded : undefined}"
      data-depth="${depth}"
    >
      <div class="topic-row ${active ? "is-active" : ""}">
        ${twisty}
        <button
          class="topic-select"
          type="button"
          data-select-topic="${escapeHtml(name)}"
          title="${escapeHtml(`${statusLabel(node.status)} · ${identity.agent} · ${identity.repoName}`)}"
        >
          <span class="status-dot status-${status}" aria-hidden="true"></span>
          <span class="topic-copy">
            <span class="topic-name-line">
              <span class="topic-name">${escapeHtml(name)}</span>
              ${metaMark}
            </span>
            <span class="topic-subline">
              <span class="topic-agent">${escapeHtml(identity.agent)}</span>
              <span class="topic-separator">/</span>
              <span class="topic-repo">${escapeHtml(identity.repoName)}</span>
            </span>
          </span>
          <span class="topic-trailing">
            <span class="turn-count">${integerText(node.turns, "0")}T</span>
            ${fallbackCount > 0 ? `<span class="fallback-badge" title="${fallbackCount} 次 quota 兜底">↓${fallbackCount}</span>` : ""}
            ${runHint}
          </span>
        </button>
      </div>
      ${hasChildren
        ? `<div ${expanded ? "" : "hidden"}>${renderTopicBranch(node.children, forceExpanded, depth + 1)}</div>`
        : ""}
    </li>
  `;
}

function topicRunHint(topic) {
  if (topic?.status === "stalled") {
    const age = topic?.running?.lastLogAgeSec;
    return `<span class="run-hint is-stalled" title="日志 ${formatDuration(age)} 未更新">stalled ${formatDuration(age)}</span>`;
  }
  if (topic?.status === "running") {
    return `<span class="run-hint" title="本轮运行时长">${formatDuration(topic?.running?.elapsedSec)}</span>`;
  }
  if (topic?.status === "deadlock") {
    return `<span class="run-hint is-deadlock" title="死锁门禁已持续 ${formatDuration(topic?.deadlock?.lockAgeSec)}">lock dead</span>`;
  }
  return "";
}

function renderTopicHeader() {
  const topic = currentTopic();
  if (!topic) {
    elements.topicHeader.innerHTML = `
      <div class="empty-glyph" aria-hidden="true">∅</div>
    `;
    return;
  }

  const identity = formatTopicIdentity(topic);
  const status = safeStatus(topic.status);
  const tone = statusTone(status);
  const running = topic.running;
  const isActive = ["running", "stalled"].includes(status) && running;
  const parent = displayValue(topic.parent, "主话题");
  const merged = topic.merged
    ? `已合并 ${formatRelativeTime(topic.merged)}`
    : topic.parent
      ? "未合并"
      : "—";
  const banners = [];
  if (status === "deadlock") {
    banners.push(`
      <div class="topic-banner is-danger">
        lock/pid ${escapeHtml(displayValue(topic.deadlock?.pid, "未知"))} 已失效，锁龄 ${escapeHtml(
          formatDuration(topic.deadlock?.lockAgeSec),
        )}。可执行 GC 诊断回收残留锁。
      </div>
    `);
  } else if (status === "stalled") {
    banners.push(`
      <div class="topic-banner">
        Agent 进程仍存活，但最新日志已 ${escapeHtml(
          formatDuration(running?.lastLogAgeSec),
        )} 未更新。先查看 Live Stream，再决定是否终止整轮。
      </div>
    `);
  }

  elements.topicHeader.innerHTML = `
    <div class="topic-header-inner">
      <div class="topic-kicker">
        <span class="kicker-accent">peer://topics</span>
        <span aria-hidden="true">/</span>
        <span class="kicker-path">${escapeHtml(topic.name)}</span>
        ${state.detailLoading ? '<span class="muted-value">· loading detail</span>' : ""}
      </div>
      <div class="header-title-row">
        <div class="header-title-group">
          <h1 class="topic-title">${escapeHtml(topic.name)}</h1>
          <div class="title-badges">
            <span class="status-badge tone-${escapeHtml(tone)}">${escapeHtml(statusLabel(status))}</span>
            ${topic.metaMissing ? '<span class="meta-badge">meta 缺失 · 首轮容错</span>' : ""}
            ${topic.quotaFallbackCount > 0
              ? `<span class="meta-badge">↓ ${integerText(topic.quotaFallbackCount)} quota 兜底</span>`
              : ""}
          </div>
        </div>
        <div class="header-actions">
          ${isActive
            ? '<button class="button stop-button" type="button" data-action="stop-round">终止整轮</button>'
            : ""}
        </div>
      </div>
      <div class="metadata-grid">
        ${metadataItem("agent", identity.agent, !topic.agent)}
        ${metadataItem("session", identity.session, !topic.session)}
        ${metadataItem("cwd", identity.cwd, !topic.cwd, true)}
        ${metadataItem("created", identity.created, !topic.created)}
        ${metadataItem("parent", parent, !topic.parent)}
        ${metadataItem("merge", merged, !topic.merged)}
      </div>
      ${banners.join("")}
    </div>
  `;
}

function metadataItem(label, value, muted = false, title = false) {
  return `
    <span class="metadata-item">
      <span class="metadata-label">${escapeHtml(label)}</span>
      <span class="metadata-value ${muted ? "is-muted" : ""}" ${title ? `title="${escapeHtml(value)}"` : ""}>${escapeHtml(value)}</span>
    </span>
  `;
}

function renderTabs() {
  const detail = state.detail ?? {};
  const topic = currentTopic() ?? {};
  const counts = {
    transcript: asArray(detail.turns).length || numberValue(topic.turns, 0),
    live: asArray(detail.rounds).length,
    plan: asArray(detail.plan?.nodes).length,
    ops: asArray(topic.running?.children).length,
  };
  elements.tabs.querySelectorAll("[data-tab]").forEach((button) => {
    const tab = button.dataset.tab;
    const active = state.tab === tab;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-selected", String(active));
    button.tabIndex = active ? 0 : -1;
    button.id = `tab-${tab}`;
    const count = button.querySelector("[data-tab-count]");
    if (count) {
      if (tab === "plan" && topic.hasPlan && counts.plan === 0) count.textContent = "·";
      else count.textContent = String(counts[tab] ?? 0);
    }
  });
  elements.tabPanel.setAttribute(
    "aria-labelledby",
    state.tab ? `tab-${state.tab}` : "tab-transcript",
  );
}

function renderActiveTab({ preserveScroll = true } = {}) {
  if (!state.selectedTopic) {
    renderPanelPlaceholder();
    return;
  }
  if (state.detailLoading && !state.detail) {
    elements.tabPanel.innerHTML = '<div class="panel-loading">正在载入话题详情…</div>';
    return;
  }
  if (state.detailError && !state.detail) {
    elements.tabPanel.innerHTML = `
      <div class="panel-error">
        <span class="empty-glyph" aria-hidden="true">!</span>
        <h3>读取话题失败</h3>
        <p>${escapeHtml(state.detailError)}</p>
        <button class="button" type="button" data-action="retry-topic">重试</button>
      </div>
    `;
    return;
  }
  if (!state.detail) {
    renderPanelPlaceholder();
    return;
  }

  const scrollKey = currentTabKey();
  const previousTop = preserveScroll ? state.tabScroll.get(scrollKey) ?? 0 : 0;
  if (state.tab === "transcript") elements.tabPanel.innerHTML = renderTranscriptView();
  if (state.tab === "live") elements.tabPanel.innerHTML = renderLiveView();
  if (state.tab === "plan") elements.tabPanel.innerHTML = renderPlanView();
  if (state.tab === "ops") elements.tabPanel.innerHTML = renderOpsView();

  if (state.tab === "live" && state.stream.autoScroll) {
    requestAnimationFrame(() => {
      elements.tabPanel.scrollTop = elements.tabPanel.scrollHeight;
    });
  } else {
    elements.tabPanel.scrollTop = previousTop;
  }
}

function renderPanelPlaceholder() {
  elements.tabPanel.innerHTML = `
    <div class="panel-placeholder">
      <span class="empty-glyph" aria-hidden="true">⌘</span>
      <p>从左侧选择话题，载入运行现场。</p>
    </div>
  `;
}

function renderBootFailure(error) {
  elements.topicHeader.innerHTML = `
    <div class="topic-header-inner">
      <div class="topic-kicker"><span class="kicker-accent">peer://offline</span></div>
      <h1 class="topic-title">无法读取本地 peer 服务</h1>
      <div class="metadata-grid">
        <span class="metadata-item">
          <span class="metadata-label">detail</span>
          <span class="metadata-value">${escapeHtml(error.message)}</span>
        </span>
      </div>
    </div>
  `;
  elements.tabPanel.innerHTML = `
    <div class="panel-error">
      <span class="empty-glyph" aria-hidden="true">⌁</span>
      <h3>后端不可达</h3>
      <p>确认 peer-dashboard 已启动，并监听当前页面使用的端口。</p>
      <button class="button" type="button" data-action="retry-overview">重新连接</button>
    </div>
  `;
  elements.topicTree.innerHTML = `
    <div class="tree-empty">
      <strong>overview 不可达</strong>
      <p>SSE 会自动重连；也可手动重试后端拉取。</p>
    </div>
  `;
}

function clearSelection() {
  state.detailRequestId += 1;
  state.detailController?.abort();
  state.selectedTopic = null;
  state.detail = null;
  state.detailLoading = false;
  state.detailError = null;
  state.tab = null;
  closeLogStream();
  safeSessionSet(SELECTED_STORAGE_KEY, "");
  renderTopicTree();
  renderTopicHeader();
  renderTabs();
  renderPanelPlaceholder();
}

async function openTopic(name, { historyMode = "replace", force = false } = {}) {
  if (!name) return;
  if (!force && state.selectedTopic === name && (state.detail || state.detailLoading)) {
    setTopicHash(name, historyMode);
    return;
  }

  const requestId = ++state.detailRequestId;
  state.detailController?.abort();
  state.detailController = new AbortController();
  closeLogStream();
  state.selectedTopic = name;
  state.detail = null;
  state.detailError = null;
  state.detailLoading = true;
  state.stream.topic = null;
  state.stream.file = null;
  state.stream.key = null;
  state.stream.log = createLogState();
  state.stream.error = null;
  state.stream.status = "idle";
  state.tab = TABS.has(state.tabByTopic.get(name)) ? state.tabByTopic.get(name) : "transcript";
  safeSessionSet(SELECTED_STORAGE_KEY, name);
  setTopicHash(name, historyMode);
  renderTopicTree();
  renderTopicHeader();
  renderTabs();
  renderActiveTab({ preserveScroll: false });

  try {
    const detail = await requestJson(`/api/topics/${encodeURIComponent(name)}`, {
      signal: state.detailController.signal,
    });
    if (requestId !== state.detailRequestId || state.selectedTopic !== name) return;
    if (!detail || typeof detail !== "object") throw new Error("详情响应不是对象");
    const summary = selectedSummary();
    state.detail = {
      ...detail,
      topic: { ...summary, ...(detail.topic ?? {}) },
      turns: asArray(detail.turns),
      rounds: asArray(detail.rounds),
      plan: detail.plan ?? null,
    };
    state.detailLoading = false;
    state.detailError = null;
    const remembered = state.tabByTopic.get(name);
    state.tab = TABS.has(remembered)
      ? remembered
      : getDefaultTab(state.detail.topic, state.detail);
    state.tabByTopic.set(name, state.tab);
    prepareLogFile();
    renderTopicHeader();
    renderTabs();
    renderActiveTab({ preserveScroll: false });
    if (state.tab === "live") ensureLogStream();
  } catch (error) {
    if (error.name === "AbortError" || requestId !== state.detailRequestId) return;
    state.detailLoading = false;
    state.detailError = error.message;
    renderTopicHeader();
    renderTabs();
    renderActiveTab({ preserveScroll: false });
  }
}

function switchTab(tab, focus = false) {
  if (!TABS.has(tab) || tab === state.tab) {
    if (focus) elements.tabs.querySelector(`[data-tab="${tab}"]`)?.focus();
    return;
  }
  state.tabScroll.set(currentTabKey(), elements.tabPanel.scrollTop);
  if (tab !== "live") closeLogStream();
  state.tab = tab;
  if (state.selectedTopic) state.tabByTopic.set(state.selectedTopic, tab);
  prepareLogFile();
  renderTabs();
  renderActiveTab({ preserveScroll: true });
  if (tab === "live") ensureLogStream();
  if (focus) elements.tabs.querySelector(`[data-tab="${tab}"]`)?.focus();
}

function prepareLogFile() {
  const rounds = asArray(state.detail?.rounds);
  const available = rounds.filter((round) => round?.logFile);
  if (available.length === 0) {
    state.stream.topic = state.selectedTopic;
    state.stream.file = null;
    state.stream.log = createLogState();
    return;
  }
  const currentStillValid =
    state.stream.topic === state.selectedTopic
    && state.stream.file
    && available.some((round) => round.logFile === state.stream.file);
  if (currentStillValid) return;

  const latestHint = state.detail?.topic?.running?.latestLogFile;
  const preferred =
    available.find((round) => round.logFile === latestHint)
    ?? available[available.length - 1];
  state.stream.topic = state.selectedTopic;
  state.stream.file = preferred.logFile;
  state.stream.key = null;
  state.stream.log = createLogState(preferred.logFile);
}

function renderTranscriptView() {
  const detail = state.detail;
  const turns = asArray(detail?.turns);
  if (turns.length === 0) {
    return emptyPanel(
      "没有对话轮次",
      "transcript.md 尚未产生可解析的轮次，或该话题仍是空壳。",
    );
  }
  const roundsByIndex = new Map(
    asArray(detail.rounds)
      .filter((round) => round?.round !== null && round?.round !== undefined)
      .map((round) => [Number(round.round), round]),
  );
  return `
    <div class="transcript-view">
      <div class="section-intro">
        <div>
          <span class="eyebrow">conversation / replay</span>
          <h3>对话回放</h3>
        </div>
        <p>${turns.length} 轮对话；quota 与 err 标记按轮次索引关联。</p>
      </div>
      <div class="turn-list">
        ${turns.map((turn) => renderTurn(turn, roundsByIndex.get(Number(turn?.index)))).join("")}
      </div>
    </div>
  `;
}

function renderTurn(turn, round) {
  const index = integerText(turn?.index, "—");
  const flags = [];
  if (round?.hasQuotaFallback) {
    flags.push(`<span class="data-flag is-warning" title="${escapeHtml(round.quotaFile ?? "quota 文件")}">quota 兜底</span>`);
  }
  if (round?.hasError) {
    flags.push('<span class="data-flag is-danger">err</span>');
  }
  if (round?.hasAnswer) {
    flags.push('<span class="data-flag is-positive">answer</span>');
  }
  const notes = [];
  if (round?.hasQuotaFallback) {
    notes.push(`
      <div class="round-note is-warning">
        <span>QUOTA FALLBACK</span>
        <span>${escapeHtml(displayValue(round.quotaFile, "quota marker"))}</span>
      </div>
    `);
  }
  if (round?.hasError) {
    notes.push(`
      <div class="round-note is-danger">
        <span>ROUND ERROR</span>
        <span>${escapeHtml(displayValue(round.errPreview, "错误详情为空，查看原始 .err 文件"))}</span>
      </div>
    `);
  }
  return `
    <article class="turn-card">
      <span class="turn-marker" aria-hidden="true"></span>
      <header class="turn-head">
        <span class="turn-index">#${escapeHtml(index)}</span>
        <span class="turn-time">${escapeHtml(displayValue(turn?.timestamp, "时间未记录"))}</span>
        <span class="turn-who">${escapeHtml(displayValue(turn?.who, "unknown"))}</span>
        ${flags.length ? `<span class="turn-flags">${flags.join("")}</span>` : ""}
      </header>
      <div class="turn-body">${escapeHtml(displayValue(turn?.body, "空轮次"))}</div>
      ${notes.join("")}
    </article>
  `;
}

function renderLiveView() {
  const rounds = asArray(state.detail?.rounds).filter((round) => round?.logFile);
  prepareLogFile();
  if (rounds.length === 0) {
    return emptyPanel("没有轮次日志", "该话题尚无 raw/00N-<agent>.log 可订阅。");
  }

  const selectedFile = state.stream.file ?? rounds[rounds.length - 1].logFile;
  const log = state.stream.log;
  const filterButtons = EVENT_FILTERS.map(
    (filter) => `
      <button
        class="event-filter ${state.stream.filter === filter.id ? "is-active" : ""}"
        type="button"
        data-event-filter="${filter.id}"
        aria-pressed="${state.stream.filter === filter.id}"
      >${filter.label}</button>
    `,
  ).join("");
  const streamLabel = {
    live: "流已连接",
    connecting: "正在连接",
    reconnecting: "流重连中",
    idle: "流未连接",
    error: "流异常",
  }[state.stream.status] ?? "流未知";
  const visibleEvents = filterLogEvents(log.events, state.stream.filter);
  const rawText = buildRawLogText(log);

  let content = "";
  if (state.stream.mode === "raw") {
    content = rawText
      ? `<div class="raw-view"><pre class="raw-output">${escapeHtml(rawText)}</pre></div>`
      : emptyPanel("原始日志为空", "等待 snapshot，或该文件暂时没有内容。");
  } else if (visibleEvents.length === 0) {
    content = `
      <div class="stream-empty">
        <strong>${log.awaitingSnapshot ? "等待新 snapshot" : "当前过滤条件无事件"}</strong>
        <p>${rawText
          ? "原始文本已有内容；如果后端未解析出结构事件，可切换到原始文本。"
          : "服务端尚未返回事件，Live Stream 会继续轮询文件增长。"}</p>
      </div>
    `;
  } else {
    content = `<div class="event-list">${visibleEvents.map(renderEvent).join("")}</div>`;
  }

  return `
    <div class="stream-view">
      <div class="stream-toolbar">
        <div class="toolbar-row">
          <label class="control-group">
            <span class="mono-label">file</span>
            <select class="select-control" id="live-file-select" aria-label="选择轮次日志">
              ${rounds.map((round) => `
                <option value="${escapeHtml(round.logFile)}" ${round.logFile === selectedFile ? "selected" : ""}>
                  R${escapeHtml(integerText(round.round))} · ${escapeHtml(round.logFile)} · ${escapeHtml(formatBytes(round.logBytes))}
                </option>
              `).join("")}
            </select>
          </label>
          <div class="segmented" aria-label="日志显示模式">
            <button
              class="segment ${state.stream.mode === "timeline" ? "is-active" : ""}"
              type="button"
              data-stream-mode="timeline"
              aria-pressed="${state.stream.mode === "timeline"}"
            >结构化</button>
            <button
              class="segment ${state.stream.mode === "raw" ? "is-active" : ""}"
              type="button"
              data-stream-mode="raw"
              aria-pressed="${state.stream.mode === "raw"}"
            >原始文本</button>
          </div>
          <div class="stream-meta">
            <span class="stream-state is-${escapeHtml(state.stream.status)}">${streamLabel}</span>
            <span>offset ${escapeHtml(integerText(log.offset, "0"))}</span>
            <span>${visibleEvents.length} events</span>
          </div>
        </div>
        <div class="toolbar-row">
          ${state.stream.mode === "timeline"
            ? `<div class="event-filters" aria-label="事件类型过滤">${filterButtons}</div>`
            : ""}
          <label class="switch-label">
            <input id="auto-scroll-toggle" type="checkbox" ${state.stream.autoScroll ? "checked" : ""}>
            自动滚底
          </label>
          ${state.stream.error
            ? `<span class="data-flag is-danger">${escapeHtml(state.stream.error)}</span>`
            : ""}
        </div>
      </div>
      ${log.awaitingSnapshot ? '<div class="awaiting-snapshot">文件已重置，等待服务端发送新的 snapshot…</div>' : ""}
      ${log.sequenceGap ? '<div class="awaiting-snapshot">检测到字节游标缺口，正在重新同步 snapshot…</div>' : ""}
      <div class="live-scroll">${content}</div>
    </div>
  `;
}

function renderEvent(event, index) {
  const category = eventCategory(event?.kind);
  const kindLabel = eventKindLabel(event?.kind);
  const title = displayValue(event?.title, kindLabel);
  const detail = detailValue(event?.detail, "");
  return `
    <article class="event-row kind-${category}">
      <div class="event-gutter">
        <span class="event-seq">${event?.seq !== null && event?.seq !== undefined
          ? `#${escapeHtml(event.seq)}`
          : `#${index + 1}`}</span>
        <span>${escapeHtml(kindLabel)}</span>
      </div>
      <div class="event-body">
        <div class="event-head">
          <span class="kind-badge kind-${category}">${escapeHtml(kindLabel)}</span>
          <span class="event-title">${escapeHtml(title)}</span>
        </div>
        ${detail ? `<pre class="event-detail">${escapeHtml(detail)}</pre>` : ""}
      </div>
    </article>
  `;
}

function buildRawLogText(log) {
  if (log.rawText) return log.rawText;
  return asArray(log.events)
    .map((event) => {
      const title = displayValue(event?.title, eventKindLabel(event?.kind));
      const detail = detailValue(event?.detail, "");
      return detail ? `[${eventKindLabel(event?.kind)}] ${title}\n${detail}` : `[${eventKindLabel(event?.kind)}] ${title}`;
    })
    .join("\n\n");
}

function renderPlanView() {
  const plan = state.detail?.plan ?? {};
  const nodes = asArray(plan.nodes);
  const decisions = asArray(plan.decisions);
  if (!plan.raw && nodes.length === 0 && decisions.length === 0) {
    return emptyPanel("没有编排计划", "该话题没有 plan.md，或计划尚未形成结构化节点。");
  }

  const nodeSection = nodes.length > 0
    ? `
      <section class="section-block">
        <header class="section-header">
          <div>
            <span class="eyebrow">orchestration / nodes</span>
            <h3>节点进度</h3>
          </div>
          <p>${nodes.length} nodes</p>
        </header>
        <div class="table-wrap">
          <table class="data-table plan-table">
            <thead>
              <tr>
                <th>节点</th>
                <th>任务</th>
                <th>Agent</th>
                <th>依赖</th>
                <th>读写</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              ${nodes.map((node) => `
                <tr>
                  <td><span class="node-name">${escapeHtml(displayValue(node?.node, "—"))}</span></td>
                  <td>${escapeHtml(displayValue(node?.task, "—"))}</td>
                  <td>${escapeHtml(displayValue(node?.agent, "—"))}</td>
                  <td>${escapeHtml(detailValue(node?.deps, "—"))}</td>
                  <td>${escapeHtml(detailValue(node?.rw, "—"))}</td>
                  <td><span class="plan-status status-${getPlanTone(node?.status)}">${escapeHtml(displayValue(node?.status, "待发"))}</span></td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      </section>
    `
    : "";

  const decisionSection = decisions.length > 0
    ? `
      <section class="section-block">
        <header class="section-header">
          <div>
            <span class="eyebrow">orchestration / decisions</span>
            <h3>决策时间线</h3>
          </div>
          <p>${decisions.length} entries</p>
        </header>
        <ol class="timeline">
          ${decisions.map(renderDecision).join("")}
        </ol>
      </section>
    `
    : "";

  return `
    <div class="plan-view">
      <div class="section-intro">
        <div>
          <span class="eyebrow">plan.md / live contract</span>
          <h3>编排计划</h3>
        </div>
        <p>节点状态与决策记录来自 plan.md 的结构化解析结果。</p>
      </div>
      ${nodeSection}
      ${decisionSection}
      ${!nodes.length && plan.raw
        ? `<pre class="raw-plan">${escapeHtml(plan.raw)}</pre>`
        : ""}
      ${nodes.length && plan.raw
        ? `<details class="raw-disclosure"><summary>查看原始 plan.md</summary><pre class="raw-plan">${escapeHtml(plan.raw)}</pre></details>`
        : ""}
    </div>
  `;
}

function renderDecision(decision) {
  const text = String(decision ?? "");
  const match = text.match(/^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.*)$/s);
  return `
    <li class="timeline-item">
      ${match
        ? `<span class="timeline-time">${escapeHtml(match[1])}</span><span>${escapeHtml(match[2])}</span>`
        : escapeHtml(text)}
    </li>
  `;
}

function renderOpsView() {
  const topic = currentTopic() ?? {};
  const running = topic.running;
  const children = asArray(running?.children);
  const rounds = [...asArray(state.detail?.rounds)].sort(
    (left, right) => numberValue(right?.round) - numberValue(left?.round),
  );

  const childRows = children.length > 0
    ? children.map((child) => `
      <tr>
        <td><span class="pid">${escapeHtml(integerText(child?.pid))}</span></td>
        <td><span class="stat-code">${escapeHtml(displayValue(child?.stat, "—"))}</span></td>
        <td>${escapeHtml(displayValue(child?.etime, "—"))}</td>
        <td class="command-cell" title="${escapeHtml(displayValue(child?.command, "—"))}">${escapeHtml(displayValue(child?.command, "—"))}</td>
        <td>
          <button class="kill-button" type="button" data-action="kill-child" data-pid="${escapeHtml(child?.pid)}">
            仅杀此子进程
          </button>
        </td>
      </tr>
    `).join("")
    : "";

  const roundRows = rounds.length > 0
    ? rounds.map((round) => `
      <tr>
        <td><span class="node-name">R${escapeHtml(integerText(round?.round))}</span></td>
        <td>${escapeHtml(displayValue(round?.agent, "unknown"))}</td>
        <td>${escapeHtml(displayValue(round?.logFile, "—"))}</td>
        <td>${escapeHtml(formatBytes(round?.logBytes))}</td>
        <td title="${escapeHtml(displayValue(round?.mtime, "—"))}">${escapeHtml(formatRelativeTime(round?.mtime))}</td>
        <td>
          <span class="round-flags">
            ${round?.hasAnswer ? '<span class="flag is-positive">answer</span>' : ""}
            ${round?.hasError ? '<span class="flag is-danger">err</span>' : ""}
            ${round?.hasQuotaFallback ? '<span class="flag is-warning">quota</span>' : ""}
            ${!round?.hasAnswer && !round?.hasError && !round?.hasQuotaFallback ? '<span class="flag">log</span>' : ""}
          </span>
        </td>
      </tr>
    `).join("")
    : "";

  return `
    <div class="ops-view">
      <div class="section-intro">
        <div>
          <span class="eyebrow">process / filesystem</span>
          <h3>子进程与文件</h3>
        </div>
        <p>子进程终止只发送 SIGTERM 给所选 PID，不终止 agent 本体。</p>
      </div>

      <div class="ops-grid">
        <section class="section-block">
          <header class="section-header">
            <div>
              <span class="eyebrow">running / children</span>
              <h3>运行子进程</h3>
            </div>
            <p>${children.length} children</p>
          </header>
          <div class="process-caption">
            <span>agent lock PID <span class="pid">${escapeHtml(displayValue(running?.pid, "—"))}</span></span>
            <span>elapsed ${escapeHtml(formatDuration(running?.elapsedSec))}</span>
            <span>last log ${escapeHtml(formatDuration(running?.lastLogAgeSec))} ago</span>
          </div>
          ${children.length > 0
            ? `
              <div class="table-wrap">
                <table class="data-table">
                  <thead>
                    <tr><th>PID</th><th>Stat</th><th>Etime</th><th>Command</th><th>Action</th></tr>
                  </thead>
                  <tbody>${childRows}</tbody>
                </table>
              </div>
            `
            : '<div class="empty-state"><p>当前没有可读的 running.children。</p></div>'}
        </section>

        <section class="section-block">
          <header class="section-header">
            <div>
              <span class="eyebrow">raw / rounds</span>
              <h3>轮次文件</h3>
            </div>
            <p>${rounds.length} rounds</p>
          </header>
          ${rounds.length > 0
            ? `
              <div class="table-wrap">
                <table class="data-table">
                  <thead>
                    <tr><th>Round</th><th>Agent</th><th>File</th><th>Size</th><th>Updated</th><th>Flags</th></tr>
                  </thead>
                  <tbody>${roundRows}</tbody>
                </table>
              </div>
            `
            : '<div class="empty-state"><p>该话题没有 raw 轮次文件。</p></div>'}
        </section>
      </div>
    </div>
  `;
}

function emptyPanel(title, description) {
  return `
    <div class="empty-state">
      <span class="empty-glyph" aria-hidden="true">∅</span>
      <h3>${escapeHtml(title)}</h3>
      <p>${escapeHtml(description)}</p>
    </div>
  `;
}

function closeLogStream() {
  if (state.stream.resyncTimer) {
    clearTimeout(state.stream.resyncTimer);
    state.stream.resyncTimer = null;
  }
  if (state.stream.source) {
    state.stream.source.close();
    state.stream.source = null;
  }
  state.stream.key = null;
  if (state.stream.status !== "idle") state.stream.status = "idle";
}

function ensureLogStream({ force = false } = {}) {
  if (state.tab !== "live" || !state.selectedTopic) return;
  prepareLogFile();
  const file = state.stream.file;
  if (!file) {
    closeLogStream();
    return;
  }
  const key = `${state.selectedTopic}:${file}`;
  if (
    !force
    && state.stream.source
    && state.stream.key === key
    && state.stream.source.readyState !== EventSource.CLOSED
  ) {
    return;
  }

  if (state.stream.topic !== state.selectedTopic || state.stream.log.file !== file) {
    state.stream.topic = state.selectedTopic;
    state.stream.file = file;
    state.stream.log = createLogState(file);
  }
  closeLogStream();
  state.stream.key = key;
  state.stream.status = "connecting";
  state.stream.error = null;

  const url = `/api/topics/${encodeURIComponent(state.selectedTopic)}/stream?file=${encodeURIComponent(file)}`;
  const source = new EventSource(url);
  state.stream.source = source;

  source.addEventListener("open", () => {
    if (state.stream.source !== source) return;
    state.stream.status = "live";
    state.stream.error = null;
    renderActiveTab({ preserveScroll: true });
  });
  source.addEventListener("snapshot", (event) => {
    if (state.stream.source !== source) return;
    applyStreamMessage("snapshot", event.data);
  });
  source.addEventListener("append", (event) => {
    if (state.stream.source !== source) return;
    applyStreamMessage("append", event.data);
  });
  source.addEventListener("reset", (event) => {
    if (state.stream.source !== source) return;
    applyStreamMessage("reset", event.data);
  });
  source.addEventListener("error", () => {
    if (state.stream.source !== source) return;
    state.stream.status = "reconnecting";
    state.stream.error = "EventSource 重连中";
    renderActiveTab({ preserveScroll: true });
  });
}

function applyStreamMessage(eventName, data) {
  let payload = {};
  if (data) {
    try {
      payload = JSON.parse(data);
    } catch {
      state.stream.error = `${eventName} 事件不是合法 JSON`;
      state.stream.status = "error";
      renderActiveTab({ preserveScroll: true });
      return;
    }
  }
  state.stream.log = applyLogMessage(state.stream.log, eventName, payload);
  if (eventName === "snapshot") {
    state.stream.status = "live";
    state.stream.error = null;
  } else if (eventName === "reset") {
    state.stream.error = null;
  }
  renderActiveTab({ preserveScroll: true });
  if (state.stream.log.sequenceGap) scheduleLogResync();
}

function scheduleLogResync() {
  if (state.stream.resyncTimer) return;
  state.stream.status = "reconnecting";
  state.stream.error = "游标缺口，重新同步 snapshot";
  renderActiveTab({ preserveScroll: true });
  state.stream.resyncTimer = setTimeout(() => {
    state.stream.resyncTimer = null;
    if (state.tab === "live" && state.selectedTopic) {
      ensureLogStream({ force: true });
    }
  }, 300);
}

function changeLogFile(file) {
  if (!file || file === state.stream.file) return;
  closeLogStream();
  state.stream.file = file;
  state.stream.log = createLogState(file);
  state.stream.status = "connecting";
  state.stream.error = null;
  renderActiveTab({ preserveScroll: false });
  if (state.tab === "live") ensureLogStream();
}

function askConfirmation({ title, body, confirmLabel = "确认执行" }) {
  if (state.confirmResolver) {
    state.confirmResolver(false);
    state.confirmResolver = null;
  }
  elements.confirmTitle.textContent = title;
  elements.confirmBody.textContent = body;
  elements.confirmOk.textContent = confirmLabel;
  if (!elements.confirmDialog.open) elements.confirmDialog.showModal();
  elements.confirmCancel.focus();
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
  });
}

function resolveConfirmation(value) {
  const resolver = state.confirmResolver;
  state.confirmResolver = null;
  if (resolver) resolver(value);
  if (elements.confirmDialog.open) elements.confirmDialog.close();
}

async function stopRound() {
  const topic = currentTopic();
  if (!topic?.running) {
    showToast("当前话题没有可终止的运行轮次", "error");
    return;
  }
  const confirmed = await askConfirmation({
    title: "终止整轮？",
    body: `将向话题 ${topic.name} 的 agent lock PID ${displayValue(topic.running.pid, "未知")} 发送 SIGTERM。这会结束整轮，不只是子进程。`,
    confirmLabel: "终止整轮",
  });
  if (!confirmed) return;
  try {
    const result = await postJson("/api/ops/stop-round", { topic: topic.name });
    showToast(result?.message ?? `已发送 SIGTERM 至 PID ${displayValue(result?.pid, topic.running.pid)}`);
    await refreshAfterMutation();
  } catch (error) {
    showToast(`终止整轮失败：${error.message}`, "error");
  }
}

async function killChild(pid) {
  const topic = currentTopic();
  const parsedPid = Number(pid);
  if (!topic || !Number.isSafeInteger(parsedPid) || parsedPid <= 0) {
    showToast("子进程 PID 无效，拒绝发送信号", "error");
    return;
  }
  const confirmed = await askConfirmation({
    title: "仅终止此子进程？",
    body: `将向 PID ${parsedPid} 发送 SIGTERM。Agent 本体 PID ${displayValue(topic.running?.pid, "未知")} 不会被终止。请确认该 PID 不是关键子任务。`,
    confirmLabel: "仅杀此子进程",
  });
  if (!confirmed) return;
  try {
    const result = await postJson("/api/ops/kill-child", {
      topic: topic.name,
      pid: parsedPid,
    });
    showToast(result?.message ?? `已向子进程 PID ${parsedPid} 发送 SIGTERM`);
    await refreshAfterMutation();
  } catch (error) {
    showToast(`终止子进程失败：${error.message}`, "error");
  }
}

async function refreshAfterMutation() {
  await Promise.allSettled([
    fetchOverview(),
    new Promise((resolve) => setTimeout(resolve, 350)).then(() =>
      openTopic(state.selectedTopic, { force: true }),
    ),
  ]);
}

async function openGcDialog() {
  state.gc.controller?.abort();
  state.gc.controller = new AbortController();
  state.gc.previewReady = false;
  state.gc.busy = false;
  elements.gcConfirm.disabled = true;
  elements.gcConfirm.textContent = "确认执行 GC";
  elements.gcClose.disabled = false;
  elements.gcDismiss.disabled = false;
  elements.gcStatus.className = "inline-status";
  elements.gcStatus.textContent = "正在读取 GC 预览…";
  elements.gcOutput.textContent = "$ peer.sh gc\n\n正在执行只读预览…";
  if (!elements.gcDialog.open) elements.gcDialog.showModal();

  try {
    const result = await requestJson("/api/ops/gc", {
      signal: state.gc.controller.signal,
    });
    elements.gcOutput.textContent = `$ peer.sh gc\n\n${stripAnsi(result?.output ?? "（无输出）")}`;
    elements.gcStatus.className = "inline-status is-success";
    elements.gcStatus.textContent = `预览完成 · exit ${displayValue(result?.exitCode, "—")}。确认后才会执行 cleanup。`;
    state.gc.previewReady = true;
    elements.gcConfirm.disabled = false;
  } catch (error) {
    if (error.name === "AbortError") return;
    elements.gcStatus.className = "inline-status is-error";
    elements.gcStatus.textContent = `预览失败：${error.message}`;
    elements.gcOutput.textContent = "$ peer.sh gc\n\n预览请求失败，未执行 cleanup。";
  }
}

async function confirmGc() {
  if (!state.gc.previewReady || state.gc.busy) return;
  state.gc.busy = true;
  elements.gcConfirm.disabled = true;
  elements.gcClose.disabled = true;
  elements.gcDismiss.disabled = true;
  elements.gcConfirm.textContent = "正在执行…";
  elements.gcStatus.className = "inline-status";
  elements.gcStatus.textContent = "已确认，正在执行 peer.sh gc --yes…";
  try {
    const result = await postJson("/api/ops/gc", { confirm: true });
    elements.gcOutput.textContent = `$ peer.sh gc --yes\n\n${stripAnsi(result?.output ?? "（无输出）")}`;
    elements.gcStatus.className = "inline-status is-success";
    elements.gcStatus.textContent = `GC 完成 · exit ${displayValue(result?.exitCode, "—")}`;
    showToast("GC 已执行，overview 正在刷新");
    await fetchOverview();
  } catch (error) {
    elements.gcStatus.className = "inline-status is-error";
    elements.gcStatus.textContent = `GC 执行失败：${error.message}`;
  } finally {
    state.gc.busy = false;
    state.gc.previewReady = false;
    elements.gcConfirm.textContent = "已执行";
    elements.gcConfirm.disabled = true;
    elements.gcClose.disabled = false;
    elements.gcDismiss.disabled = false;
  }
}

function closeGcDialog() {
  if (state.gc.busy) return;
  state.gc.controller?.abort();
  if (elements.gcDialog.open) elements.gcDialog.close();
}

function showToast(message, type = "success") {
  clearTimeout(state.toastTimer);
  elements.toast.textContent = String(message);
  elements.toast.className = `toast is-visible ${type === "error" ? "is-error" : ""}`;
  state.toastTimer = setTimeout(() => {
    elements.toast.className = "toast";
  }, type === "error" ? 5200 : 3000);
}

function bindEvents() {
  elements.topicSearch.addEventListener("input", () => {
    state.filters.query = elements.topicSearch.value;
    renderTopicTree();
  });

  elements.statusFilters.addEventListener("click", (event) => {
    const button = event.target.closest("[data-topic-filter]");
    if (!button) return;
    state.filters.status = button.dataset.topicFilter;
    renderFilterPills();
    renderTopicTree();
  });

  elements.repoFilter.addEventListener("change", () => {
    state.filters.repo = elements.repoFilter.value;
    renderTopicTree();
  });

  elements.alerts.addEventListener("click", () => {
    const stats = getTopicStats(summaryTopics());
    if (stats.abnormal === 0) {
      showToast("当前没有卡住、死锁或失败话题");
      return;
    }
    state.filters.status = "abnormal";
    renderFilterPills();
    renderTopicTree();
    elements.topicSearch.focus();
  });

  elements.topicTree.addEventListener("click", (event) => {
    const toggle = event.target.closest("[data-toggle-topic]");
    if (toggle) {
      const topic = toggle.dataset.toggleTopic;
      if (state.collapsed.has(topic)) state.collapsed.delete(topic);
      else state.collapsed.add(topic);
      persistCollapsedTopics();
      renderTopicTree();
      return;
    }
    const select = event.target.closest("[data-select-topic]");
    if (select) openTopic(select.dataset.selectTopic, { historyMode: "push" });
  });

  elements.locks.addEventListener("click", (event) => {
    const target = event.target.closest("[data-select-topic]");
    if (!target) return;
    const name = target.dataset.selectTopic;
    if (summaryTopics().some((topic) => topic?.name === name)) {
      openTopic(name, { historyMode: "push" });
    } else {
      showToast(`锁持有话题 ${name} 不在 overview 中`, "error");
    }
  });

  elements.tabs.addEventListener("click", (event) => {
    const button = event.target.closest("[data-tab]");
    if (button) switchTab(button.dataset.tab);
  });

  elements.tabs.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...elements.tabs.querySelectorAll("[data-tab]")];
    const current = buttons.indexOf(document.activeElement);
    let next = current;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = buttons.length - 1;
    if (event.key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
    if (event.key === "ArrowRight") next = (current + 1) % buttons.length;
    const target = buttons[next];
    if (target) switchTab(target.dataset.tab, true);
  });

  elements.topicHeader.addEventListener("click", (event) => {
    const action = event.target.closest("[data-action]");
    if (action?.dataset.action === "stop-round") stopRound();
  });

  elements.tabPanel.addEventListener("click", (event) => {
    const action = event.target.closest("[data-action]");
    if (action?.dataset.action === "retry-overview") {
      fetchOverview();
      if (!state.overviewSource) connectOverviewStream();
      return;
    }
    if (action?.dataset.action === "retry-topic" && state.selectedTopic) {
      openTopic(state.selectedTopic, { force: true });
      return;
    }
    if (action?.dataset.action === "kill-child") {
      killChild(action.dataset.pid);
      return;
    }
    const mode = event.target.closest("[data-stream-mode]");
    if (mode) {
      state.stream.mode = mode.dataset.streamMode;
      renderActiveTab({ preserveScroll: true });
      return;
    }
    const filter = event.target.closest("[data-event-filter]");
    if (filter) {
      state.stream.filter = filter.dataset.eventFilter;
      state.tabScroll.set(currentTabKey(), elements.tabPanel.scrollTop);
      renderActiveTab({ preserveScroll: true });
    }
  });

  elements.tabPanel.addEventListener("change", (event) => {
    if (event.target.id === "live-file-select") {
      changeLogFile(event.target.value);
    }
    if (event.target.id === "auto-scroll-toggle") {
      state.stream.autoScroll = event.target.checked;
      if (state.stream.autoScroll) {
        elements.tabPanel.scrollTop = elements.tabPanel.scrollHeight;
      }
    }
  });

  elements.tabPanel.addEventListener("scroll", () => {
    if (state.tab) state.tabScroll.set(currentTabKey(), elements.tabPanel.scrollTop);
  });

  elements.gcButton.addEventListener("click", openGcDialog);
  elements.gcClose.addEventListener("click", closeGcDialog);
  elements.gcDismiss.addEventListener("click", closeGcDialog);
  elements.gcConfirm.addEventListener("click", confirmGc);
  elements.gcDialog.addEventListener("cancel", (event) => {
    if (state.gc.busy) event.preventDefault();
  });

  elements.confirmOk.addEventListener("click", () => resolveConfirmation(true));
  elements.confirmCancel.addEventListener("click", () => resolveConfirmation(false));
  elements.confirmX.addEventListener("click", () => resolveConfirmation(false));
  elements.confirmDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveConfirmation(false);
  });

  document.addEventListener("keydown", (event) => {
    if (
      event.key === "/"
      && !event.metaKey
      && !event.ctrlKey
      && !event.altKey
      && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)
    ) {
      event.preventDefault();
      elements.topicSearch.focus();
    }
  });

  window.addEventListener("hashchange", () => {
    const name = hashTopic();
    if (name && name !== state.selectedTopic) openTopic(name, { historyMode: "none" });
  });
}

function boot() {
  renderFilterPills();
  bindEvents();
  connectOverviewStream();
  fetchOverview();
}

boot();
