// [INPUT]: 无运行时依赖，TypeScript 全局 Window 接口扩展声明
// [OUTPUT]: 声明 PeerDashboardBridge 与 window.peerDashboard / window.peerDesktop / __peerDashboardDiagnostics 类型
// [POS]: dashboard/web/src/types 的 Electron 预加载桥类型补充文件
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

export {};

declare global {
  interface PeerDashboardBridge {
    isElectron: true;
    onSelectTopic: (callback: (name: string) => void) => void;
    onRefreshOverview: (callback: () => void) => void;
  }

  interface Window {
    peerDashboard?: PeerDashboardBridge;
    peerDesktop?: PeerDashboardBridge;
    __peerDashboardDiagnostics?: {
      errors: string[];
    };
  }
}
