// [INPUT]: 依赖 clsx 与 tailwind-merge
// [OUTPUT]: 导出 cn（Tailwind 条件类名无冲突合并）与 errorMessage（未知异常对象安全转字符串）
// [POS]: dashboard/web/src/lib 的最底层通用工具函数，无业务领域依赖
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function errorMessage(error: unknown, fallback = "未知错误") {
  return error instanceof Error ? error.message : String(error || fallback);
}
