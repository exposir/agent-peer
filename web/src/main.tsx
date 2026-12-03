import React, { Component, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "motion/react";

import { Dashboard } from "./components/Dashboard";
import { useDashboardStore } from "./store/use-dashboard-store";
import "./index.css";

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
