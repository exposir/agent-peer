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
