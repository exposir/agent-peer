// [INPUT]: 依赖 ../lib/api（clearDeadlock/clearDeadlocks/stopRound）与 ../store/use-toast-store
// [OUTPUT]: 导出 useTopicCloseActions，封装单卡清死锁、批量清异常锁与停止运行中轮次的确认框状态与异步提交
// [POS]: dashboard/web/src/hooks 的话题止损动作状态机，被 BoardView 与 Inspector 共享复用
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useState } from "react";

import { clearDeadlock, clearDeadlocks, stopRound } from "../lib/api";
import { errorMessage } from "../lib/utils";
import { useToastStore } from "../store/use-toast-store";
import type { TopicSummary } from "../types";

type PendingClose =
  | { type: "clear"; topics: string[] }
  | { type: "stop"; topic: string; pid: number | null };

export interface TopicCloseDialog {
  title: string;
  description: string;
  detail: string;
  confirmLabel: string;
}

export function useTopicCloseActions(onComplete?: () => void) {
  const [pending, setPending] = useState<PendingClose | null>(null);
  const [busy, setBusy] = useState(false);
  const notify = useToastStore((state) => state.notify);

  function requestTopicClose(topic: TopicSummary) {
    if (topic.status === "deadlock") {
      setPending({ type: "clear", topics: [topic.name] });
      return;
    }
    if (topic.status === "running" || topic.status === "stalled") {
      setPending({
        type: "stop",
        topic: topic.name,
        pid: topic.running?.pid ?? null,
      });
    }
  }

  function requestDeadlocksClose(topics: TopicSummary[]) {
    const names = topics
      .filter((topic) => topic.status === "deadlock")
      .map((topic) => topic.name);
    if (names.length) setPending({ type: "clear", topics: names });
  }

  async function confirm() {
    if (!pending || busy) return;
    setBusy(true);
    try {
      if (pending.type === "clear") {
        if (pending.topics.length === 1) {
          await clearDeadlock(pending.topics[0]);
          notify(`已清理残留锁：${pending.topics[0]}`, "success");
        } else {
          const result = await clearDeadlocks(pending.topics);
          const skipped = result.skipped.length;
          notify(
            `已清理 ${result.cleared.length} 个残留锁${
              skipped ? `，跳过 ${skipped} 个` : ""
            }`,
            result.cleared.length ? "success" : "info",
          );
        }
      } else {
        await stopRound(pending.topic);
        notify(`已发送停止信号：${pending.topic}`, "success");
      }
      setPending(null);
      onComplete?.();
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  const dialog: TopicCloseDialog | null = pending
    ? pending.type === "clear"
      ? {
          title:
            pending.topics.length === 1
              ? "清理残留锁"
              : `批量清理 ${pending.topics.length} 个残留锁`,
          description:
            "将先回收该轮残留的孤儿会话进程（如有），再移除失效的 lock 目录与 round marker。meta、transcript、raw、plan 等历史数据全部保留。",
          detail: pending.topics.join("\n"),
          confirmLabel:
            pending.topics.length === 1
              ? "确认清理"
              : `确认清理 ${pending.topics.length} 个`,
        }
      : {
          title: "停止当前轮次",
          description:
            "将向该话题仍存活的 peer.sh 进程发送 SIGTERM；不会删除对话、计划或日志。",
          detail: `topic=${pending.topic}\npid=${pending.pid ?? "—"}`,
          confirmLabel: "确认停轮",
        }
    : null;

  return {
    busy,
    dialog,
    requestTopicClose,
    requestDeadlocksClose,
    cancel: () => {
      if (!busy) setPending(null);
    },
    confirm: () => void confirm(),
  };
}
