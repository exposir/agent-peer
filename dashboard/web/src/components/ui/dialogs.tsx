// [INPUT]: 依赖 react-dom createPortal、motion/react、lucide-react 与 ./primitives
// [OUTPUT]: 导出 DialogFrame 通用模态框骨架（含 ESC 关闭与遮罩动画）与 ConfirmDialog 高危运维二次确认框
// [POS]: dashboard/web/src/components/ui 的模态交互原语层，支撑杀进程、停轮次、清死锁与 GC 弹窗
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { useEffect } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, LoaderCircle, X } from "lucide-react";

import { cn } from "../../lib/utils";
import { Button, IconButton } from "./primitives";

interface DialogFrameProps {
  open: boolean;
  title: string;
  eyebrow?: string;
  onClose: () => void;
  busy?: boolean;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
}

export function DialogFrame({
  open,
  title,
  eyebrow,
  onClose,
  busy = false,
  children,
  footer,
  className,
}: DialogFrameProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose, open]);

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[80] grid place-items-center bg-black/55 p-4 backdrop-blur-[2px]"
          onMouseDown={(event) => {
            if (event.currentTarget === event.target && !busy) onClose();
          }}
        >
          <motion.section
            initial={{ opacity: 0, y: 4, scale: 0.988 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 2, scale: 0.99 }}
            transition={{ duration: 0.15 }}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            className={cn(
              "w-full max-w-[560px] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[var(--surface-elevated)] shadow-[0_24px_80px_rgba(0,0,0,0.5)]",
              className,
            )}
          >
            <header className="flex items-start justify-between gap-3 border-b border-[var(--border)] px-4 py-3">
              <div className="min-w-0">
                {eyebrow && (
                  <div className="mb-1 text-[9px] font-semibold uppercase tracking-[0.12em] text-[var(--subtle-foreground)]">
                    {eyebrow}
                  </div>
                )}
                <h2 className="text-[14px] font-semibold tracking-[-0.015em]">
                  {title}
                </h2>
              </div>
              <IconButton label="关闭" size="xs" disabled={busy} onClick={onClose}>
                <X className="h-3.5 w-3.5" />
              </IconButton>
            </header>
            <div className="max-h-[min(70vh,680px)] overflow-auto px-4 py-4">
              {children}
            </div>
            {footer && (
              <footer className="flex items-center justify-end gap-2 border-t border-[var(--border)] px-4 py-3">
                {footer}
              </footer>
            )}
          </motion.section>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

export function ConfirmDialog({
  open,
  title,
  description,
  detail,
  confirmLabel = "确认",
  busy = false,
  danger = false,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  description: React.ReactNode;
  detail?: React.ReactNode;
  confirmLabel?: string;
  busy?: boolean;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <DialogFrame
      open={open}
      title={title}
      eyebrow="destructive operation"
      onClose={onCancel}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex gap-3">
        <span
          className={cn(
            "mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full border",
            danger
              ? "border-[var(--red-border)] bg-[var(--red-bg)] text-[var(--red)]"
              : "border-[var(--amber-border)] bg-[var(--amber-bg)] text-[var(--amber)]",
          )}
        >
          <AlertTriangle className="h-4 w-4" />
        </span>
        <div className="min-w-0 text-[12px] leading-5 text-[var(--muted-foreground)]">
          <p>{description}</p>
          {detail && (
            <div className="mt-3 whitespace-pre-wrap rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--code-bg)] px-3 py-2 font-mono text-[11px] text-[var(--code-fg)]">
              {detail}
            </div>
          )}
        </div>
      </div>
    </DialogFrame>
  );
}
