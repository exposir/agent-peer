// [INPUT]: 依赖 node:path、./board-reader.mjs、./store-parsers.mjs（含 Ensemble 托管话题判定）与 ./orchestration-node.mjs 的并发/构件辅助
// [OUTPUT]: 导出 orchestrationFlowMethods（getOrchestration 多轮次波次/边/死锁/阶段合成器与 getOrchestrationSnapshot 缓存，透传 convergeState 三态与节点家族 effectiveStatus，排除 Ensemble 托管话题）
// [POS]: dashboard/src 的编排全链路 DAG/波次/黑板证据合成引擎，驱动前端 Flow 编排视图与主任务实时进展推导
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import path from "node:path";

import { isConvergePost, readBoard } from "./board-reader.mjs";
import {
  BRANCH_DONE_PEER_STATES,
  STAGE_LABELS,
  TASK_DONE_STATUSES,
  collectArtifacts,
  computePeakConcurrency,
  median,
} from "./orchestration-node.mjs";
import {
  aggregateUsage,
  assertTopicName,
  compactPreview,
  isEnsembleManagedTopic,
  isEnsembleManagedTopicName,
  parsePlanMarkdown,
  parseTimestampMs,
  readText,
  trimOrNull,
} from "./store-parsers.mjs";

const NODE_STATUS_PRIORITY = {
  deadlock: 0,
  stalled: 1,
  running: 2,
  unmerged: 3,
  failed: 4,
  merged: 5,
  idle: 6,
};

function assignEffectiveStatuses(nodes) {
  const byName = new Map(nodes.map((node) => [node.name, node]));
  const childrenByParent = new Map();
  for (const node of nodes) {
    if (!node.parent || node.parent === node.name || !byName.has(node.parent)) {
      continue;
    }
    const list = childrenByParent.get(node.parent);
    if (list) list.push(node);
    else childrenByParent.set(node.parent, [node]);
  }
  const resolved = new Map();
  const visiting = new Set();
  const resolve = (node) => {
    const cached = resolved.get(node.name);
    if (cached) return cached;
    if (visiting.has(node.name)) return node.status;
    visiting.add(node.name);
    let best = node.status;
    let bestPriority = NODE_STATUS_PRIORITY[best] ?? 6;
    for (const child of childrenByParent.get(node.name) || []) {
      const childStatus = resolve(child);
      const priority = NODE_STATUS_PRIORITY[childStatus] ?? 6;
      if (priority < bestPriority) {
        best = childStatus;
        bestPriority = priority;
      }
    }
    visiting.delete(node.name);
    resolved.set(node.name, best);
    return best;
  };
  for (const node of nodes) {
    node.effectiveStatus = resolve(node);
  }
}

export const orchestrationFlowMethods = {
  async getOrchestration(topic) {
    assertTopicName(topic);
    const requestedRecord = await this._collectTopic(topic);
    const rootTopic = await this.resolveRootTopic(topic);
    const rootRecord =
      rootTopic === topic ? requestedRecord : await this._collectTopic(rootTopic);
    const rootSummary = rootRecord.summary;
    const familyNames = (await this.collectFamilyNames(rootTopic, rootSummary)).filter(
      (name) => !isEnsembleManagedTopicName(name),
    );
    if (!familyNames.includes(topic)) familyNames.push(topic);

    const records = await Promise.all(
      familyNames.map(async (name) => {
        if (name === topic) return requestedRecord;
        if (name === rootTopic) return rootRecord;
        try {
          return await this._collectTopic(name);
        } catch {
          return null;
        }
      }),
    );
    const validRecords = records
      .filter(Boolean)
      .filter(
        (record) =>
          !isEnsembleManagedTopic(record.summary.name, record.summary.cwd),
      );

    const rootDir = rootRecord.dir;
    const [planText, board, artifacts] = await Promise.all([
      rootSummary.hasPlan ? readText(path.join(rootDir, "plan.md")) : null,
      readBoard(rootDir),
      collectArtifacts(rootDir),
    ]);
    const plan = parsePlanMarkdown(planText);

    const nowMs = this.nowMs();
    const details = await Promise.all(
      validRecords.map((record) =>
        this._collectOrchestrationNode(record, { rootTopic, nowMs }),
      ),
    );
    const nodes = details.map((item) => item.node);
    assignEffectiveStatuses(nodes);
    const nodeNames = new Set(nodes.map((node) => node.name));

    for (const node of nodes) {
      node.taskIds = board.tasks
        .filter((task) => task.owner === node.name)
        .map((task) => task.id);
      node.postCount = board.posts.filter(
        (post) => post.topic === node.name || post.from === node.name,
      ).length;
    }

    const timeline = details
      .flatMap((item) => item.timeline)
      .sort(
        (left, right) =>
          left.startMs - right.startMs ||
          left.endMs - right.endMs ||
          left.topic.localeCompare(right.topic) ||
          left.round - right.round ||
          left.id.localeCompare(right.id),
      );

    const boardTicks = board.posts.map((post) => ({
      seq: post.seq,
      timeMs: parseTimestampMs(post.time),
      time: post.time ?? null,
      topic: post.topic ?? null,
      author: post.from ?? null,
      kind: post.kind ?? null,
      taskId: post.taskId ?? null,
      replyTo: post.replyTo ?? null,
      preview: compactPreview(post.text, 120),
    }));

    const branchNodes = nodes.filter((node) => node.role === "branch");
    const branchCount = branchNodes.length;
    const runningCount = nodes.filter((node) => node.isRunning).length;
    const deadlockCount = nodes.filter((node) => node.status === "deadlock").length;
    const failedStatusCount = nodes.filter((node) => node.status === "failed").length;
    const failedCount = nodes.filter(
      (node) => node.status === "failed" || node.status === "deadlock",
    ).length;
    const mergedCount = branchNodes.filter(
      (node) => Boolean(node.mergedAt) || node.status === "merged",
    ).length;
    const postsCount = board.posts.length;
    const tasksTotal = board.tasks.length;
    const tasksDone = board.tasks.filter((task) =>
      TASK_DONE_STATUSES.has(task.status),
    ).length;
    const hasConvergePost = board.posts.some(isConvergePost);
    const branchDone = (node) =>
      Boolean(
        node.mergedAt ||
          node.closedAt ||
          node.status === "merged" ||
          BRANCH_DONE_PEER_STATES.has(node.peerState),
      );
    const converged =
      hasConvergePost ||
      (runningCount === 0 &&
        ((tasksTotal > 0 && tasksDone === tasksTotal) ||
          (branchCount > 0 && branchNodes.every(branchDone))));
    let convergeState = "none";
    if (converged) {
      convergeState = "converged";
    } else if (
      tasksTotal > 0 ||
      branchCount > 0 ||
      runningCount > 0 ||
      deadlockCount > 0 ||
      failedStatusCount > 0
    ) {
      convergeState = "pending";
    }
    const peakConcurrency = computePeakConcurrency(timeline);
    const medianBranchDurationMs = median(
      branchNodes.map((node) => node.durationMs),
    );
    const usage = aggregateUsage(nodes);
    const goal = rootSummary.goal || requestedRecord.summary.goal || null;
    const summaryText =
      rootSummary.summary || requestedRecord.summary.summary || null;

    let timeStartMs = null;
    let timeEndMs = null;
    const includeTime = (value) => {
      if (!Number.isFinite(value)) return;
      if (timeStartMs === null || value < timeStartMs) timeStartMs = value;
      if (timeEndMs === null || value > timeEndMs) timeEndMs = value;
    };
    for (const item of timeline) {
      includeTime(item.startMs);
      includeTime(item.endMs);
    }
    for (const tick of boardTicks) includeTime(tick.timeMs);
    if (timeStartMs === null) {
      timeStartMs = nowMs;
      timeEndMs = nowMs;
    }
    const timeWindow = {
      startMs: timeStartMs,
      endMs: timeEndMs,
      durationMs: Math.max(0, timeEndMs - timeStartMs),
    };

    const markerText = [
      goal,
      summaryText,
      ...board.posts
        .filter((post) => post.kind === "contract")
        .map((post) => post.text),
    ]
      .filter(Boolean)
      .join("\n");
    const hasAsyncMarker =
      markerText.includes("--async") || /task\s+split/i.test(markerText);
    let mode = "solo";
    if (board.tasks.length > 0 || hasAsyncMarker) mode = "discuss_async";
    else if (board.posts.length > 0 || rootTopic.startsWith("discuss-")) mode = "discuss";
    else if (rootTopic.startsWith("spawn-")) mode = "spawn";
    else if (plan.nodes.length > 0) mode = "plan";
    else if (branchCount > 0 || (rootSummary.branches || []).length > 0) mode = "fork";

    const anyProgress = nodes.some(
      (node) =>
        node.turns > 0 ||
        (node.usage && node.usage.turns > 0) ||
        ["merged", "unmerged", "failed", "deadlock"].includes(node.status),
    );
    const openTaskCount = board.tasks.filter(
      (task) => task.status === "open" || task.status === "claimed",
    ).length;
    const unmergedBranches = branchNodes.filter(
      (node) => !node.mergedAt && !node.closedAt,
    ).length;

    const stages = [];
    if (branchCount > 0) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "done",
        detail: `已分发 ${branchCount} 个分支`,
      });
    } else if (tasksTotal > 0) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "done",
        detail: `异步任务池 ${tasksTotal} 项`,
      });
    } else if (runningCount > 0) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "active",
        detail: "单话题执行中",
      });
    } else if (anyProgress) {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "done",
        detail: "单话题执行",
      });
    } else {
      stages.push({
        key: "dispatch",
        label: STAGE_LABELS.dispatch,
        status: "idle",
        detail: "单话题，尚无调度",
      });
    }

    if (deadlockCount > 0) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "error",
        detail: `死锁 ${deadlockCount}${failedStatusCount ? ` · 失败 ${failedStatusCount}` : ""}`,
      });
    } else if (failedStatusCount > 0) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "warning",
        detail: `${failedStatusCount} 个节点失败 · ${runningCount} 运行`,
      });
    } else if (runningCount > 0) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "active",
        detail: `${runningCount} 个节点运行中 · 共 ${nodes.length} 节点`,
      });
    } else if (anyProgress) {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "done",
        detail: `已执行 ${nodes.length} 个节点${mergedCount ? ` · 已合并 ${mergedCount}` : ""}`,
      });
    } else {
      stages.push({
        key: "execute",
        label: STAGE_LABELS.execute,
        status: "idle",
        detail: "等待执行",
      });
    }

    if (postsCount === 0 && tasksTotal === 0) {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "idle",
        detail: "无黑板记录",
      });
    } else if (converged) {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "done",
        detail: `${postsCount} 帖 · 任务 ${tasksDone}/${tasksTotal} · 已收敛`,
      });
    } else if (convergeState === "none") {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "idle",
        detail: `${postsCount} 帖 · 任务 ${tasksDone}/${tasksTotal} · 已归档`,
      });
    } else if (runningCount > 0 || openTaskCount > 0) {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "active",
        detail: `${postsCount} 帖 · 任务 ${tasksDone}/${tasksTotal} · 进行中`,
      });
    } else {
      stages.push({
        key: "board",
        label: STAGE_LABELS.board,
        status: "warning",
        detail: `${postsCount} 帖 · 任务 ${tasksDone}/${tasksTotal} · 未收敛`,
      });
    }

    if (converged) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "done",
        detail: tasksTotal > 0 ? `已收敛 · 任务 ${tasksDone}/${tasksTotal}` : "已收敛",
      });
    } else if (deadlockCount > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "error",
        detail: `${deadlockCount} 个节点死锁，无法收敛`,
      });
    } else if (failedStatusCount > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "warning",
        detail: `${failedStatusCount} 个节点失败，待恢复`,
      });
    } else if (runningCount > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "active",
        detail: "执行中，等待收敛",
      });
    } else if (unmergedBranches > 0) {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "warning",
        detail: `尚有 ${unmergedBranches} 个分支未合并`,
      });
    } else {
      stages.push({
        key: "converge",
        label: STAGE_LABELS.converge,
        status: "idle",
        detail: convergeState === "none" ? "已归档" : "等待收敛",
      });
    }

    const edges = [];
    const edgeIds = new Set();
    const addEdge = (edge) => {
      if (
        !edge.from ||
        !edge.to ||
        edge.from === edge.to ||
        !nodeNames.has(edge.from) ||
        !nodeNames.has(edge.to) ||
        edgeIds.has(edge.id)
      ) {
        return;
      }
      edgeIds.add(edge.id);
      edges.push({
        id: edge.id,
        from: edge.from,
        to: edge.to,
        kind: edge.kind,
        label: edge.label || "",
        active: Boolean(edge.active),
      });
    };
    const resolveNode = (value) => {
      const text = trimOrNull(value);
      return text && nodeNames.has(text) ? text : null;
    };
    const resolvePostNode = (post) =>
      post ? resolveNode(post.topic) || resolveNode(post.from) : null;

    for (const node of nodes) {
      if (node.role === "root") continue;
      const parentName = resolveNode(node.parent) || rootTopic;
      addEdge({
        id: `dispatch:${parentName}->${node.name}`,
        from: parentName,
        to: node.name,
        kind: "dispatch",
        label: node.task ? compactPreview(node.task, 48) : "branch",
        active: node.isRunning,
      });
    }

    const taskById = new Map(board.tasks.map((task) => [task.id, task]));
    for (const task of board.tasks) {
      const owner = resolveNode(task.owner);
      if (!owner) continue;
      let from = rootTopic;
      if (task.parentId !== null && task.parentId !== undefined) {
        const parentTask = taskById.get(task.parentId);
        const parentOwner = parentTask ? resolveNode(parentTask.owner) : null;
        if (parentOwner) from = parentOwner;
      }
      if (from === owner) from = rootTopic;
      addEdge({
        id: `task:${task.id}`,
        from,
        to: owner,
        kind: "board_task",
        label: `#${task.id} ${compactPreview(task.title, 40)}`.trim(),
        active: task.status === "claimed",
      });
    }

    const postBySeq = new Map(board.posts.map((post) => [post.seq, post]));
    const replyPairs = new Map();
    for (const post of board.posts) {
      if (post.replyTo === null || post.replyTo === undefined) continue;
      const original = postBySeq.get(post.replyTo);
      const from = resolvePostNode(original);
      const to = resolvePostNode(post);
      if (!from || !to || from === to) continue;
      const key = `${from}->${to}`;
      const info = replyPairs.get(key) || { count: 0 };
      info.count += 1;
      replyPairs.set(key, info);
    }
    for (const [key, info] of replyPairs) {
      const separator = key.indexOf("->");
      const from = key.slice(0, separator);
      const to = key.slice(separator + 2);
      addEdge({
        id: `post:${key}`,
        from,
        to,
        kind: "board_post",
        label: `reply ×${info.count}`,
        active: false,
      });
    }
    for (const post of board.posts) {
      if (post.taskId === null || post.taskId === undefined) continue;
      const task = taskById.get(post.taskId);
      const owner = task ? resolveNode(task.owner) : null;
      if (!owner) continue;
      const from = resolvePostNode(post) || rootTopic;
      if (from === owner || from === rootTopic) continue;
      addEdge({
        id: `post_task:${post.taskId}:${from}->${owner}`,
        from,
        to: owner,
        kind: "board_post",
        label: `#${post.taskId}`,
        active: task.status === "claimed",
      });
    }

    for (const node of branchNodes) {
      if (node.mergedAt) {
        addEdge({
          id: `merge:${node.name}`,
          from: node.name,
          to: rootTopic,
          kind: "merge",
          label: "merged",
          active: false,
        });
      }
    }
    if (hasConvergePost) {
      for (const node of branchNodes) {
        addEdge({
          id: `converge:${node.name}`,
          from: node.name,
          to: rootTopic,
          kind: "converge",
          label: "converge",
          active: false,
        });
      }
    }
    for (const planNode of plan.nodes || []) {
      const target = trimOrNull(planNode.node);
      if (!target) continue;
      const deps = String(planNode.deps ?? "")
        .split(/[,，;；\s]+/)
        .map((dep) => dep.trim())
        .filter(
          (dep) =>
            dep &&
            dep !== "-" &&
            dep !== "—" &&
            dep !== "无" &&
            dep.toLowerCase() !== "none",
        );
      for (const dep of deps) {
        const id = `plan:${dep}->${target}`;
        if (edgeIds.has(id)) continue;
        edgeIds.add(id);
        edges.push({
          id,
          from: dep,
          to: target,
          kind: "plan_dep",
          label: `${dep} → ${target}`,
          active: false,
        });
      }
    }

    return {
      generatedAt: this.nowIso(),
      requestedTopic: topic,
      rootTopic,
      mode,
      goal,
      summaryText,
      stages,
      convergeState,
      metrics: {
        nodeCount: nodes.length,
        branchCount,
        runningCount,
        failedCount,
        mergedCount,
        peakConcurrency,
        wallDurationMs: timeWindow.durationMs,
        medianBranchDurationMs,
        postsCount,
        tasksTotal,
        tasksDone,
        converged,
        convergeState,
        rootStatus: nodes.find((node) => node.role === "root")?.effectiveStatus ?? null,
        usage,
      },
      timeWindow,
      nodes,
      edges,
      timeline,
      boardTicks,
      board: {
        source: board.source,
        head: board.head,
        counts: board.counts,
        posts: board.posts,
        tasks: board.tasks,
      },
      plan,
      artifacts,
    };
  },

  async getOrchestrationSnapshot(topic) {
    assertTopicName(topic);
    if (
      this._watching &&
      this._overviewSnapshot &&
      this._orchCache.has(topic)
    ) {
      const cached = this._orchCache.get(topic);
      const memberTouched = cached.memberNames.some(
        (name) => this._dirtyTopics.has(name) || this._activeTopics.has(name),
      );
      if (!memberTouched) {
        return cached;
      }
    }
    const payload = await this.getOrchestration(topic);
    const jsonBuffer = Buffer.from(JSON.stringify(payload));
    const entry = {
      revision: this._revision,
      memberNames: payload.nodes.map((node) => node.name),
      payload,
      jsonBuffer,
    };
    if (this._watching) {
      if (this._orchCache.size >= 24) {
        const oldestKey = this._orchCache.keys().next().value;
        this._orchCache.delete(oldestKey);
      }
      this._orchCache.set(topic, entry);
    }
    return entry;
  },

};
