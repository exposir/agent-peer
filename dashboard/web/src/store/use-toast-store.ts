// [INPUT]: 依赖 zustand
// [OUTPUT]: 导出 useToastStore（toasts 队列、notify 定时自动消隐入队与 dismiss 手动关闭）
// [POS]: dashboard/web/src/store 的全局瞬态通知状态源，由运维动作钩子写入并由 ToastViewport 订阅渲染
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { create } from "zustand";

export type ToastTone = "info" | "success" | "error";

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

interface ToastStore {
  toasts: ToastItem[];
  notify: (message: string, tone?: ToastTone) => void;
  dismiss: (id: number) => void;
}

let toastId = 0;

export const useToastStore = create<ToastStore>((set, get) => ({
  toasts: [],
  notify: (message, tone = "info") => {
    const id = ++toastId;
    set({ toasts: [...get().toasts, { id, message, tone }].slice(-3) });
    window.setTimeout(() => get().dismiss(id), tone === "error" ? 5000 : 3200);
  },
  dismiss: (id) =>
    set({ toasts: get().toasts.filter((toast) => toast.id !== id) }),
}));
