#!/usr/bin/env node
// [INPUT]: 依赖 node:path、node:url 与 ../src/server.mjs 的 createServer 工厂
// [OUTPUT]: 解析 --host/--port/--peer-home/--public-dir/--peer-sh 命令行参数并启动本地 HTTP 看板服务
// [POS]: dashboard/bin 的独立命令行启动入口（package.json bin），支持无 Electron 纯浏览器模式运行
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "../src/server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

function usage() {
  return `Usage: peer-dashboard [options]

Options:
  --host <host>         Bind host (default: 127.0.0.1)
  --port <port>         Bind port (default: 8788)
  --peer-home <path>    Peer data directory (default: $PEER_HOME or ~/.peer)
  --public-dir <path>   Static frontend directory (default: ./public)
  --peer-sh <path>      peer.sh path (default: auto-detect)
  -h, --help            Show this help
`;
}

function parseArgs(argv) {
  const options = {
    host: process.env.PEER_DASHBOARD_HOST || process.env.HOST || "127.0.0.1",
    port: Number(process.env.PEER_DASHBOARD_PORT || process.env.PORT || 8788),
    peerHome: process.env.PEER_HOME,
    publicDir: path.join(REPO_ROOT, "public"),
    peerSh: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${argument} requires a value`);
      index += 1;
      return value;
    };

    if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--host") {
      options.host = next();
    } else if (argument === "--port") {
      options.port = Number(next());
    } else if (argument === "--peer-home") {
      options.peerHome = path.resolve(next());
    } else if (argument === "--public-dir") {
      options.publicDir = path.resolve(next());
    } else if (argument === "--peer-sh") {
      options.peerSh = path.resolve(next());
    } else {
      throw new Error(`unknown option: ${argument}`);
    }
  }

  if (
    !Number.isInteger(options.port) ||
    options.port < 0 ||
    options.port > 65535
  ) {
    throw new Error(`invalid port: ${options.port}`);
  }
  return options;
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`peer-dashboard: ${error.message}`);
  console.error(usage());
  process.exit(2);
}

if (options.help) {
  process.stdout.write(usage());
  process.exit(0);
}

const server = createServer({
  peerHome: options.peerHome,
  publicDir: options.publicDir,
  peerSh: options.peerSh,
});

server.on("error", (error) => {
  console.error(`peer-dashboard: ${error.message}`);
  process.exitCode = 1;
});

server.listen(options.port, options.host, () => {
  const address = server.address();
  const host =
    typeof address === "object" && address
      ? address.address.includes(":")
        ? `[${address.address}]`
        : address.address
      : options.host;
  const port =
    typeof address === "object" && address ? address.port : options.port;
  console.log(`peer-dashboard listening on http://${host}:${port}`);
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`peer-dashboard: ${signal}, shutting down`);
  const force = setTimeout(() => process.exit(1), 3000);
  force.unref();
  server.close(() => {
    clearTimeout(force);
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
