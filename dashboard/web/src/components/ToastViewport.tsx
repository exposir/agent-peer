// [INPUT]: 依赖 motion/react、lucide-react、../store/use-toast-store 与 ./ui/primitives
// [OUTPUT]: 导出 ToastViewport 右下角浮动通知视口，带进出场动画展示操作成功、提示与错误反馈
// [POS]: dashboard/web/src/components 的全局轻提示挂载点，位于 Dashboard 顶层门户
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { AnimatePresence, motion } from "motion/react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";

import { useToastStore } from "../store/use-toast-store";
import { IconButton } from "./ui/primitives";

const toneIcon = {
  info: Info,
  success: CheckCircle2,
  error: AlertCircle,
};

export function ToastViewport() {
  const toasts = useToastStore((state) => state.toasts);
  const dismiss = useToastStore((state) => state.dismiss);

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[90] flex w-[min(360px,calc(100vw-32px))] flex-col gap-2">
      <AnimatePresence initial={false}>
        {toasts.map((toast) => {
          const Icon = toneIcon[toast.tone];
          return (
            <motion.div
              key={toast.id}
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 3 }}
              transition={{ duration: 0.14 }}
              className="pointer-events-auto flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-strong)] bg-[var(--surface-elevated)] px-3 py-2.5 shadow-[0_12px_36px_rgba(0,0,0,0.28)]"
            >
              <Icon
                className={
                  toast.tone === "error"
                    ? "h-4 w-4 text-[var(--red)]"
                    : toast.tone === "success"
                      ? "h-4 w-4 text-[var(--green)]"
                      : "h-4 w-4 text-[var(--blue)]"
                }
              />
              <span className="min-w-0 flex-1 text-[11.5px] leading-4 text-[var(--foreground)]">
                {toast.message}
              </span>
              <IconButton
                label="关闭提示"
                size="xs"
                onClick={() => dismiss(toast.id)}
              >
                <X className="h-3 w-3" />
              </IconButton>
            </motion.div>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
