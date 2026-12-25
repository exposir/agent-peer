// [INPUT]: 依赖 electron 主进程 API、../src/peer-store.mjs、../src/server.mjs 及同目录 path-env/status-summary/window-state/smoke-check
// [OUTPUT]: 启动嵌入式本地 HTTP 服务、BrowserWindow（含渲染进程崩溃退避自愈）、休眠唤醒重连刷新、macOS 托盘与 needs_you/deadlock 徽标通知、单实例锁与窗口几何持久化生命周期
// [POS]: dashboard/electron 的桌面应用主入口（package.json main），统筹进程预热、托盘联动、原生通知与优雅退出
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  app,
  nativeImage,
  powerMonitor,
  screen,
  shell,
} from "electron";

import { PeerStore } from "../src/peer-store.mjs";
import { createServer } from "../src/server.mjs";
import { installGuiPath } from "./path-env.mjs";
import { executeSmokeCheck } from "./smoke-check.mjs";
import {
  buildPeerMenuTemplate,
  diffNewTopicAlerts,
  summarizePeerOverview,
} from "./status-summary.mjs";
import {
  captureWindowState,
  loadWindowState,
  normalizeWindowState,
  saveWindowState,
} from "./window-state.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(HERE, "..");
const ASSET_ROOT = APP_ROOT.endsWith(".asar")
  ? `${APP_ROOT}.unpacked`
  : APP_ROOT;
const PUBLIC_DIR = path.join(ASSET_ROOT, "public");
const PRELOAD_PATH = path.join(HERE, "preload.cjs");
const TRAY_ICON_PATH = path.join(ASSET_ROOT, "assets", "trayTemplate.png");
const SELECT_TOPIC_CHANNEL = "peer-dashboard:select-topic";
const REFRESH_OVERVIEW_CHANNEL = "peer-dashboard:refresh-overview";
const POLL_INTERVAL_MS = parsedMilliseconds(
  process.env.PEER_DASHBOARD_REFRESH_MS,
  2500,
);
const RENDERER_RECOVERY_BASE_MS = 1000;
const RENDERER_RECOVERY_MAX_MS = 30_000;
const RENDERER_STABLE_RESET_MS = 30_000;
const SMOKE_EXIT_MS = parsedMilliseconds(
  process.env.PEER_DASHBOARD_SMOKE_EXIT_MS,
  null,
);
const WAKE_REFRESH_MIN_MS = 1000;
const IS_SMOKE = SMOKE_EXIT_MS !== null;
const SMOKE_SCREENSHOT_PATH = process.env.PEER_DASHBOARD_SMOKE_SCREENSHOT
  ? path.resolve(process.env.PEER_DASHBOARD_SMOKE_SCREENSHOT)
  : null;

installGuiPath();

const userDataOverride = process.env.PEER_DASHBOARD_USER_DATA;
if (userDataOverride) {
  app.setPath("userData", path.resolve(userDataOverride));
}
app.setName("Peer Dashboard");

let mainWindow = null;
let tray = null;
let peerStore = null;
let embeddedServer = null;
let localOrigin = null;
let pollTimer = null;
let smokeTimer = null;
let windowStateTimer = null;
let refreshInFlight = false;
let smokeCheckStarted = false;
const smokeConsoleErrors = [];
let quitting = false;
let quitInProgress = false;
let lastSummary = null;
let lastTraySignature = null;
let knownAlertKeys = null;
let rendererRecoveryAttempt = 0;
let rendererRecoveryTimer = null;
let rendererStableTimer = null;
let lastWakeRefreshAt = 0;

function parsedMilliseconds(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`invalid millisecond value: ${value}`);
  }
  return Math.floor(number);
}

function safeExternalUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function openExternalUrl(value) {
  const safeUrl = safeExternalUrl(value);
  if (!safeUrl) return;
  shell.openExternal(safeUrl).catch((error) => {
    console.error(`[peer-dashboard] failed to open external URL: ${error.message}`);
  });
}

function isLocalUrl(value) {
  if (!localOrigin) return false;
  try {
    return new URL(value).origin === localOrigin;
  } catch {
    return false;
  }
}

function handleNavigation(url) {
  if (isLocalUrl(url)) return true;
  openExternalUrl(url);
  return false;
}

async function listenEmbeddedServer() {
  const server = createServer({
    store: peerStore,
    peerHome: peerStore.peerHome,
    publicDir: PUBLIC_DIR,
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  if (!address || typeof address !== "object") {
    server.close();
    throw new Error("embedded server did not expose a TCP address");
  }
  return {
    server,
    origin: `http://127.0.0.1:${address.port}`,
  };
}

async function closeEmbeddedServer() {
  const server = embeddedServer;
  embeddedServer = null;
  if (!server?.listening) return;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    }, 1000);
    forceTimer.unref?.();
    server.close(finish);
    server.closeIdleConnections?.();
  });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  app.focus({ steal: true });
}

function selectTopicFromTray(name) {
  showMainWindow();
  if (!mainWindow || !name) return;
  if (mainWindow.webContents.isLoading()) {
    const target = new URL(localOrigin);
    target.searchParams.set("topic", name);
    mainWindow.loadURL(target.href).catch((error) => {
      console.error(`[peer-dashboard] failed to open topic URL: ${error.message}`);
    });
    return;
  }
  mainWindow.webContents.send(SELECT_TOPIC_CHANNEL, name);
}

function hasVisiblePlacement(state) {
  if (state.x === null || state.y === null) return false;
  return screen.getAllDisplays().some((display) => {
    const area = display.workArea;
    return (
      state.x + 160 >= area.x &&
      state.y >= area.y &&
      state.x < area.x + area.width - 160 &&
      state.y + 80 < area.y + area.height
    );
  });
}

function persistWindowStateSoon() {
  clearTimeout(windowStateTimer);
  windowStateTimer = setTimeout(() => {
    void persistWindowState();
  }, 250);
}

async function persistWindowState() {
  clearTimeout(windowStateTimer);
  windowStateTimer = null;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    await saveWindowState(
      app.getPath("userData"),
      captureWindowState(mainWindow),
    );
  } catch (error) {
    console.error(`[peer-dashboard] failed to save window state: ${error.message}`);
  }
}

function notifyTopicAlerts(alerts) {
  const list = Array.isArray(alerts) ? alerts : [];
  const nextKeys = new Set(list.map((alert) => alert.key));
  if (knownAlertKeys === null) {
    knownAlertKeys = nextKeys;
    return;
  }
  const freshAlerts = diffNewTopicAlerts(knownAlertKeys, list);
  knownAlertKeys = nextKeys;
  if (IS_SMOKE || freshAlerts.length === 0) return;
  if (typeof Notification !== "function") return;
  if (typeof Notification.isSupported === "function" && !Notification.isSupported()) {
    return;
  }
  for (const alert of freshAlerts) {
    try {
      new Notification({ title: alert.title, body: alert.body }).show();
    } catch (error) {
      console.error(
        `[peer-dashboard] failed to show notification: ${error.message}`,
      );
    }
  }
}

function clearRendererRecoveryTimers() {
  clearTimeout(rendererRecoveryTimer);
  rendererRecoveryTimer = null;
  clearTimeout(rendererStableTimer);
  rendererStableTimer = null;
}

function scheduleRendererRecovery(window, details) {
  if (!window || window.isDestroyed()) return;
  if (IS_SMOKE) {
    void requestQuit(1);
    return;
  }
  const delayMs = Math.min(
    RENDERER_RECOVERY_BASE_MS * 2 ** rendererRecoveryAttempt,
    RENDERER_RECOVERY_MAX_MS,
  );
  rendererRecoveryAttempt += 1;
  clearTimeout(rendererRecoveryTimer);
  rendererRecoveryTimer = setTimeout(() => {
    rendererRecoveryTimer = null;
    if (window.isDestroyed()) return;
    console.error(
      `[peer-dashboard] reloading renderer after crash (reason=${details?.reason || "unknown"}, attempt=${rendererRecoveryAttempt})`,
    );
    window.webContents.reload();
  }, delayMs);
  rendererRecoveryTimer.unref?.();
}

function scheduleRendererStableReset() {
  clearTimeout(rendererStableTimer);
  rendererStableTimer = setTimeout(() => {
    rendererStableTimer = null;
    rendererRecoveryAttempt = 0;
  }, RENDERER_STABLE_RESET_MS);
  rendererStableTimer.unref?.();
}

function createWindow(initialState) {
  const state = normalizeWindowState(initialState);
  const visible = hasVisiblePlacement(state);
  const window = new BrowserWindow({
    title: "Peer Dashboard",
    width: state.width,
    height: state.height,
    minWidth: 820,
    minHeight: 560,
    ...(visible ? { x: state.x, y: state.y } : { center: true }),
    show: false,
    backgroundColor: "#111310",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });

  mainWindow = window;
  if (state.maximized) window.maximize();
  window.loadURL(localOrigin).catch((error) => {
    console.error(`[peer-dashboard] failed to load dashboard: ${error.message}`);
  });

  window.once("ready-to-show", () => {
    if (!IS_SMOKE) showMainWindow();
  });
  window.on("focus", refreshAfterWake);
  window.on("show", refreshAfterWake);
  window.on("resize", persistWindowStateSoon);
  window.on("move", persistWindowStateSoon);
  window.on("maximize", persistWindowStateSoon);
  window.on("unmaximize", persistWindowStateSoon);
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      window.hide();
      return;
    }
    void persistWindowState();
  });
  window.on("closed", () => {
    mainWindow = null;
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: "deny" };
  });
  for (const eventName of ["will-navigate", "will-redirect"]) {
    window.webContents.on(eventName, (event, url) => {
      if (!handleNavigation(url)) event.preventDefault();
    });
  }
  window.webContents.on("did-finish-load", () => {
    scheduleRendererStableReset();
    void runSmokeCheck();
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    console.error(
      `[peer-dashboard] renderer process gone: reason=${details?.reason || "unknown"} exitCode=${details?.exitCode ?? "unknown"}`,
    );
    scheduleRendererRecovery(window, details);
  });
  window.webContents.on("console-message", (details) => {
    if (!IS_SMOKE) return;
    const severity = details.level;
    const text = details.message || "";
    if (severity === "error" || severity === 3) {
      smokeConsoleErrors.push(String(text));
    }
  });
  window.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame) return;
      console.error(
        `[peer-dashboard] load failed ${errorCode} ${errorDescription}: ${validatedUrl}`,
      );
      if (IS_SMOKE) void requestQuit(1);
    },
  );
}

function trayActions() {
  return {
    openDashboard: showMainWindow,
    refresh: () => refreshStatus({ notifyWindow: true }),
    openBrowser: () => openExternalUrl(localOrigin),
    quit: () => requestQuit(0),
    selectTopic: selectTopicFromTray,
  };
}

function setTrayMenu(summary) {
  if (!tray) return;
  tray.setContextMenu(
    Menu.buildFromTemplate(buildPeerMenuTemplate(summary, trayActions())),
  );
}

function traySignature(summary) {
  return JSON.stringify({
    trayTitle: summary.trayTitle || "",
    tooltip: summary.tooltip || "",
    dockBadge: summary.dockBadge || "",
    menuSummary: summary.menuSummary || "",
    active: (summary.activeTopics || []).map((t) => `${t.name}:${t.label}`),
    failed: (summary.recentFailedTopics || []).map((t) => `${t.name}:${t.label}`),
    overflow: summary.failedOverflowCount || 0,
  });
}

function updateTray(summary) {
  lastSummary = summary;
  const signature = traySignature(summary);
  if (signature === lastTraySignature) return;
  lastTraySignature = signature;
  if (tray) {
    tray.setTitle(summary.trayTitle);
    tray.setToolTip(summary.tooltip);
    setTrayMenu(summary);
  }
  if (process.platform === "darwin" && app.dock) {
    app.dock.setBadge(summary.dockBadge);
  }
}

function updateTrayError(error) {
  lastTraySignature = null;
  if (!tray) return;
  const message = String(error?.message || error || "unknown error").slice(0, 160);
  tray.setTitle("!");
  tray.setToolTip(`Peer Dashboard · 刷新失败：${message}`);
  setTrayMenu({
    menuSummary: `刷新失败 · ${message}`,
    menuTopics: [],
  });
  if (process.platform === "darwin" && app.dock) app.dock.setBadge("!");
}

function refreshAfterWake() {
  if (!peerStore) return;
  const now = Date.now();
  if (now - lastWakeRefreshAt < WAKE_REFRESH_MIN_MS) return;
  lastWakeRefreshAt = now;
  if (typeof peerStore.forceReconcile === "function") {
    peerStore.forceReconcile();
  } else if (typeof peerStore.invalidate === "function") {
    peerStore.invalidate();
  }
  void refreshStatus({ notifyWindow: true });
}

async function refreshStatus({ notifyWindow = false } = {}) {
  if (refreshInFlight || !peerStore) return lastSummary;
  refreshInFlight = true;
  try {
    const overview = await peerStore.getOverview();
    const summary = summarizePeerOverview(overview);
    updateTray(summary);
    notifyTopicAlerts(summary.topicAlerts);
    if (notifyWindow && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(REFRESH_OVERVIEW_CHANNEL);
    }
    return summary;
  } catch (error) {
    console.error(`[peer-dashboard] status refresh failed: ${error.message}`);
    updateTrayError(error);
    return lastSummary;
  } finally {
    refreshInFlight = false;
  }
}

function createTray() {
  const image = nativeImage.createFromPath(TRAY_ICON_PATH);
  if (image.isEmpty()) {
    throw new Error(`tray icon is missing: ${TRAY_ICON_PATH}`);
  }
  image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip("Peer Dashboard · 读取中");
  setTrayMenu({
    menuSummary: "Peer Dashboard · 读取中",
    menuTopics: [],
  });
}

function installApplicationMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: "about" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: "查看",
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          { role: "toggleDevTools" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
        ],
      },
      {
        label: "窗口",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          { type: "separator" },
          { role: "front" },
        ],
      },
    ]),
  );
}


async function runSmokeCheck() {
  if (!IS_SMOKE || smokeCheckStarted) return;
  smokeCheckStarted = true;
  await executeSmokeCheck({
    mainWindow,
    localOrigin,
    smokeConsoleErrors,
    smokeScreenshotPath: SMOKE_SCREENSHOT_PATH,
    smokeExitMs: SMOKE_EXIT_MS,
    onScheduleQuit: (timer) => {
      smokeTimer = timer;
    },
    requestQuit,
  });
}

async function requestQuit(exitCode = 0) {
  if (quitInProgress) return;
  quitInProgress = true;
  quitting = true;
  clearInterval(pollTimer);
  pollTimer = null;
  clearTimeout(smokeTimer);
  smokeTimer = null;
  clearTimeout(windowStateTimer);
  windowStateTimer = null;
  clearRendererRecoveryTimers();
  await persistWindowState();
  tray?.destroy();
  tray = null;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  await closeEmbeddedServer();
  peerStore?.close?.();
  console.log(`[peer-dashboard] exit code=${exitCode}; embedded server closed`);
  app.exit(exitCode);
}

async function startDesktop() {
  peerStore = new PeerStore({ watch: true });
  // Pre-warm the in-memory overview snapshot in parallel with server + window startup
  const warmup = peerStore.getOverviewSnapshot().catch(() => null);
  const [running, initialState] = await Promise.all([
    listenEmbeddedServer(),
    loadWindowState(app.getPath("userData")),
  ]);
  embeddedServer = running.server;
  localOrigin = running.origin;
  installApplicationMenu();
  createWindow(initialState);
  createTray();
  await warmup;
  await refreshStatus();
  if (!IS_SMOKE) app.dock?.show();
  powerMonitor.on("resume", refreshAfterWake);
  peerStore.onChange(() => {
    void refreshStatus();
  });
  pollTimer = setInterval(() => {
    void refreshStatus();
  }, Math.max(2000, POLL_INTERVAL_MS));
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });
  app.on("activate", () => {
    showMainWindow();
  });
  app.on("before-quit", (event) => {
    if (quitInProgress) return;
    event.preventDefault();
    void requestQuit(0);
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !quitting) void requestQuit(0);
  });
  app
    .whenReady()
    .then(startDesktop)
    .catch(async (error) => {
      console.error(`[peer-dashboard] startup failed: ${error.stack || error.message}`);
      await requestQuit(1);
    });
}
