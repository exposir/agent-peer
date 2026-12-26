// [INPUT]: 依赖 lucide-react、../lib/api 控制面请求、../store/use-toast-store 通知与 ./ui/dialogs 的 ConfirmDialog
// [OUTPUT]: 导出 InspectorComposer 交互控制面底栏（支持 ⌘Enter 续聊派发、超时一键续跑、未合入分支一键合入、branch-only 禁用误合入与分支安全丢弃）
// [POS]: dashboard/web/src/components 的双向控制闭环组件，固定挂载于 Inspector 底部，将只读详情升级为可交互编排控制台
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  GitMerge,
  LoaderCircle,
  RotateCcw,
  Send,
  Trash2,
} from "lucide-react";

import {
  dropTopicBranch,
  mergeTopicBranch,
  sendTopicMessage,
} from "../lib/api";
import { errorMessage } from "../lib/utils";
import { useToastStore } from "../store/use-toast-store";
import type { TopicSummary } from "../types";
import { ConfirmDialog } from "./ui/dialogs";
import { Badge, Button } from "./ui/primitives";

const DEFAULT_RESUME_PROMPT =
  "继续推进上一轮未收尾的工作：先核查当前已完成进度与剩余缺口，补齐收尾并汇报结论。";

export function InspectorComposer({
  topic,
  branches,
  onSwitchToLive,
  onCompleted,
}: {
  topic: TopicSummary;
  branches: TopicSummary[];
  onSwitchToLive: () => void;
  onCompleted: () => void;
}) {
  const notify = useToastStore((state) => state.notify);
  const draftsRef = useRef<Map<string, string>>(new Map());
  const [draft, setDraft] = useState(
    () => draftsRef.current.get(topic.name) || "",
  );
  const [sending, setSending] = useState(false);
  const [actionBusy, setActionBusy] = useState<
    "resume" | "merge" | "merge-unmerged" | "drop" | null
  >(null);
  const [confirmDropOpen, setConfirmDropOpen] = useState(false);

  useEffect(() => {
    setDraft(draftsRef.current.get(topic.name) || "");
    setConfirmDropOpen(false);
  }, [topic.name]);

  const isAnchor = topic.session === "anchor";
  const isSynthetic = topic.name.startsWith("host:");
  const isRunning = topic.status === "running" || topic.status === "stalled";
  const canChat = !isAnchor && !isSynthetic && (!topic.metaMissing || isRunning);
  const isBranchOnly = topic.worktreeState === "branch-only";

  const isUnmergedBranch = Boolean(
    topic.parent &&
      !topic.merged &&
      !topic.mergedAt &&
      !topic.closedAt &&
      !isRunning &&
      topic.status !== "deadlock",
  );
  const unmergedChildrenCount = !topic.parent
    ? branches.filter(
        (b) =>
          !b.merged &&
          !b.mergedAt &&
          !b.closedAt &&
          b.status !== "running" &&
          b.status !== "stalled",
      ).length
    : 0;
  const canResume = Boolean(
    canChat &&
      topic.status === "failed" &&
      (topic.failureReason === "timeout" ||
        topic.failureReason === "interrupted" ||
        topic.failureReason === "quota" ||
        topic.turns > 0),
  );

  const hasQuickActions =
    canResume || isUnmergedBranch || unmergedChildrenCount > 0;

  function updateDraft(value: string) {
    setDraft(value);
    if (value) {
      draftsRef.current.set(topic.name, value);
    } else {
      draftsRef.current.delete(topic.name);
    }
  }

  async function submitMessage(rawMessage: string, isQuickResume = false) {
    const trimmed = rawMessage.trim();
    if (!trimmed || sending || actionBusy) return;
    if (isQuickResume) setActionBusy("resume");
    else setSending(true);
    try {
      const res = await sendTopicMessage(topic.name, {
        message: trimmed,
        wait: isRunning,
      });
      if (!isQuickResume) {
        updateDraft("");
      }
      notify(res.message || `已向 ${topic.name} 发送消息`, "success");
      onSwitchToLive();
      onCompleted();
    } catch (error) {
      notify(errorMessage(error, "发送失败"), "error");
    } finally {
      setSending(false);
      setActionBusy(null);
    }
  }

  async function handleMerge(unmergedAll: boolean) {
    if (sending || actionBusy) return;
    if (!unmergedAll && isBranchOnly) return;
    setActionBusy(unmergedAll ? "merge-unmerged" : "merge");
    try {
      const res = await mergeTopicBranch(topic.name, {
        unmerged: unmergedAll,
        land: !unmergedAll && Boolean(topic.worktreePath),
      });
      notify(res.message || `已合入 ${topic.name}`, "success");
      onCompleted();
    } catch (error) {
      notify(errorMessage(error, "合入失败"), "error");
    } finally {
      setActionBusy(null);
    }
  }

  async function handleConfirmDrop() {
    if (actionBusy) return;
    setActionBusy("drop");
    try {
      const res = await dropTopicBranch(topic.name, false);
      setConfirmDropOpen(false);
      notify(res.message || `已丢弃分支 ${topic.name}`, "success");
      onCompleted();
    } catch (error) {
      notify(errorMessage(error, "丢弃分支失败"), "error");
    } finally {
      setActionBusy(null);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitMessage(draft, false);
    }
  }

  if (isSynthetic) return null;

  return (
    <footer className="inspector-composer" data-inspector-composer>
      {hasQuickActions ? (
        <div className="composer-actions-bar" data-composer-actions>
          {canResume ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={Boolean(actionBusy) || sending}
              data-inspector-action="resume-topic"
              onClick={() => void submitMessage(DEFAULT_RESUME_PROMPT, true)}
            >
              {actionBusy === "resume" ? (
                <LoaderCircle className="h-3 w-3 animate-spin" />
              ) : (
                <RotateCcw className="h-3 w-3" />
              )}
              {topic.failureReason === "timeout" ? "超时续跑" : "一键续跑"}
            </Button>
          ) : null}

          {isUnmergedBranch ? (
            <>
              <Button
                size="xs"
                variant="secondary"
                disabled={Boolean(actionBusy) || sending || isBranchOnly}
                data-inspector-action="merge-branch"
                title={
                  isBranchOnly
                    ? "仅余分支，请用 CLI 恢复或清理"
                    : topic.worktreePath
                      ? "合入隔离 worktree 代码并归档回主话题"
                      : "将分支结论归档合入主话题"
                }
                onClick={() => void handleMerge(false)}
              >
                {actionBusy === "merge" ? (
                  <LoaderCircle className="h-3 w-3 animate-spin" />
                ) : (
                  <GitMerge className="h-3 w-3" />
                )}
                {topic.worktreePath ? "合入代码与结论" : "合入主话题"}
              </Button>
              {isBranchOnly ? (
                <span
                  className="composer-branch-only-hint"
                  data-branch-only-hint
                >
                  仅余分支，请用 CLI 恢复或清理
                </span>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                disabled={Boolean(actionBusy) || sending}
                data-inspector-action="drop-branch"
                onClick={() => setConfirmDropOpen(true)}
              >
                <Trash2 className="h-3 w-3" />
                丢弃分支
              </Button>
            </>
          ) : null}

          {unmergedChildrenCount > 0 ? (
            <Button
              size="xs"
              variant="secondary"
              disabled={Boolean(actionBusy) || sending}
              data-inspector-action="merge-unmerged"
              onClick={() => void handleMerge(true)}
            >
              {actionBusy === "merge-unmerged" ? (
                <LoaderCircle className="h-3 w-3 animate-spin" />
              ) : (
                <GitMerge className="h-3 w-3" />
              )}
              汇总未合入 ({unmergedChildrenCount})
            </Button>
          ) : null}
        </div>
      ) : null}

      {canChat ? (
        <div className="composer-input-row">
          <textarea
            rows={2}
            value={draft}
            disabled={sending}
            data-composer-input
            className="composer-textarea"
            placeholder={
              isRunning
                ? `轮次运行中，输入指令将自动排队 (--wait) 发送给 ${topic.agent || "agent"}… (⌘Enter)`
                : `向 ${topic.agent || "agent"} 发送续聊指令… (⌘Enter 发送)`
            }
            onChange={(event) => updateDraft(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          <div className="composer-send-col">
            {isRunning ? (
              <Badge tone="blue" mono>
                排队
              </Badge>
            ) : null}
            <Button
              size="xs"
              variant="primary"
              disabled={!draft.trim() || sending || Boolean(actionBusy)}
              data-composer-send
              aria-label="发送续聊消息"
              onClick={() => void submitMessage(draft, false)}
            >
              {sending ? (
                <LoaderCircle className="h-3 w-3 animate-spin" />
              ) : (
                <Send className="h-3 w-3" />
              )}
              发送
            </Button>
          </div>
        </div>
      ) : (
        <div className="composer-readonly-note" data-composer-readonly>
          {isAnchor
            ? "锚点主话题仅承载并行分支与黑板，点击任一子分支即可直接对话或合入。"
            : "该话题尚未建立持久化会话元数据，暂不支持续聊。"}
        </div>
      )}

      {confirmDropOpen ? (
        <ConfirmDialog
          open
          title={`丢弃分支 ${topic.name}`}
          description="将标记该分支为已关闭并安全回收其托管 worktree（保留历史 transcript 与 state.json）。"
          detail={topic.worktreePath || topic.cwd || topic.name}
          confirmLabel="确认丢弃"
          danger
          busy={actionBusy === "drop"}
          onCancel={() => setConfirmDropOpen(false)}
          onConfirm={() => void handleConfirmDrop()}
        />
      ) : null}
    </footer>
  );
}
