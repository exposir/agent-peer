// [INPUT]: 依赖 react-dom/client、motion/react、./components/Dashboard、./store/use-dashboard-store、./index.css 与 ./styles/canvas-dag.css
// [OUTPUT]: 挂载 React 19 根应用、顶层错误边界 AppErrorBoundary、全局异常采集器与 Electron IPC 话题跳转订阅
// [POS]: dashboard/web/src 的浏览器渲染进程启动入口，被 web/index.html 直接加载
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";

import { Dashboard } from "./components/Dashboard";
import { useDashboardStore } from "./store/use-dashboard-store";
import "./index.css";
import "./styles/canvas-dag.css";

const diagnostics = { errors: [] as string[] };
window.__peerDashboardDiagnostics = diagnostics;
window.addEventListener("error", (event) => {
  diagnostics.errors.push(event.error?.stack || event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  diagnostics.errors.push(
    reason instanceof Error ? reason.stack || reason.message : String(reason),
  );
});

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    diagnostics.errors.push(`${error.stack || error.message}\n${info.componentStack}`);
  }

  render() {
    if (this.state.error) {
      return (
        <main data-peer-board className="fatal-screen">
          <h1>Peer Dashboard failed to render</h1>
          <p>{this.state.error.message}</p>
        </main>
      );
    }
    return this.props.children;
  }
}

document.documentElement.dataset.theme =
  useDashboardStore.getState().theme;

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MotionConfig reducedMotion="user">
      <AppErrorBoundary>
        <Dashboard />
      </AppErrorBoundary>
    </MotionConfig>
  </React.StrictMode>,
);
