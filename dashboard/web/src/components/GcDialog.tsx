// [INPUT]: 依赖 ../lib/api（previewGc/executeGc）、../store/use-toast-store 与 ./ui/dialogs 的 DialogFrame
// [OUTPUT]: 导出 GcDialog 垃圾回收预览与确认执行模态框，展示待清理陈旧话题/孤儿锁预览输出并回传执行通知
// [POS]: dashboard/web/src/components 的运维清理弹窗，由 TopBar 的 GC 按钮触发挂载
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect, useState } from "react";
import { LoaderCircle, TerminalSquare } from "lucide-react";

import { executeGc, previewGc } from "../lib/api";
import { errorMessage } from "../lib/utils";
import { useToastStore } from "../store/use-toast-store";
import type { OpsResult } from "../types";
import { Button } from "./ui/primitives";
import { DialogFrame } from "./ui/dialogs";

export function GcDialog({
  open,
  onClose,
  onExecuted,
}: {
  open: boolean;
  onClose: () => void;
  onExecuted: () => void;
}) {
  const notify = useToastStore((state) => state.notify);
  const [preview, setPreview] = useState<OpsResult | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [executing, setExecuting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPreview(null);
    setPreviewError(null);
    setBusy(true);
    void previewGc()
      .then((value) => setPreview(value))
      .catch((error) => setPreviewError(errorMessage(error)))
      .finally(() => setBusy(false));
  }, [open]);

  async function execute() {
    if (!preview || executing) return;
    setExecuting(true);
    try {
      const result = await executeGc();
      setPreview(result);
      notify(`GC 完成 · exit ${result.exitCode ?? "—"}`, "success");
      onExecuted();
    } catch (error) {
      notify(`GC 执行失败：${errorMessage(error)}`, "error");
    } finally {
      setExecuting(false);
    }
  }

  return (
    <DialogFrame
      open={open}
      title="GC 诊断"
      eyebrow="maintenance / preview first"
      onClose={onClose}
      busy={executing}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={executing}>
            关闭
          </Button>
          <Button
            variant="danger"
            disabled={!preview || busy || executing}
            onClick={() => void execute()}
          >
            {executing && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            确认执行 GC
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2 text-[11.5px] text-[var(--muted-foreground)]">
          <TerminalSquare className="h-4 w-4 text-[var(--subtle-foreground)]" />
          <span>
            先执行只读预览；确认输出后再调用 <code>peer.sh gc --yes</code>。
          </span>
        </div>
        {busy && (
          <div className="flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[11.5px] text-[var(--muted-foreground)]">
            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            正在执行 GC 预览…
          </div>
        )}
        {previewError && (
          <div className="rounded-[var(--radius-md)] border border-[var(--red-border)] bg-[var(--red-bg)] px-3 py-2 text-[11.5px] text-[var(--red)]">
            {previewError}
          </div>
        )}
        <pre className="terminal-output max-h-[46vh] min-h-[180px] whitespace-pre-wrap rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-3 font-mono text-[11px] leading-5 text-[var(--code-fg)]">
          {preview?.output || (busy ? "$ peer.sh gc" : "$ peer.sh gc\n\n暂无输出")}
        </pre>
      </div>
    </DialogFrame>
  );
}
