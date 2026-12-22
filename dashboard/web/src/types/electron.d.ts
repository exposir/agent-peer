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
