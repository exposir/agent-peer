// [INPUT]: 依赖 electron 的 contextBridge 与 ipcRenderer
// [OUTPUT]: 向渲染进程安全注入 window.peerDashboard / window.peerDesktop 只读 IPC 订阅桥（选话题与刷新概览）
// [POS]: dashboard/electron 的沙箱预加载脚本，隔离 Node 特权并标记 documentElement.dataset.electron
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

const { contextBridge, ipcRenderer } = require("electron");

const SELECT_TOPIC_CHANNEL = "peer-dashboard:select-topic";
const REFRESH_OVERVIEW_CHANNEL = "peer-dashboard:refresh-overview";

function subscribe(channel, callback) {
  if (typeof callback !== "function") return;
  ipcRenderer.on(channel, (_event, value) => callback(value));
}

function markElectronDocument() {
  if (document.documentElement) {
    document.documentElement.dataset.electron = "true";
    return;
  }
  window.addEventListener("DOMContentLoaded", markElectronDocument, { once: true });
}

markElectronDocument();

function createBridgeApi() {
  return {
    isElectron: true,
    onSelectTopic(callback) {
      subscribe(SELECT_TOPIC_CHANNEL, callback);
    },
    onRefreshOverview(callback) {
      subscribe(REFRESH_OVERVIEW_CHANNEL, callback);
    },
  };
}

contextBridge.exposeInMainWorld("peerDashboard", createBridgeApi());
contextBridge.exposeInMainWorld("peerDesktop", createBridgeApi());
