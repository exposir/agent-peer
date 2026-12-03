import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT, "public");

async function readPublic(relativePath) {
  return fs.readFile(path.join(PUBLIC_DIR, relativePath), "utf8");
}

async function assetFiles() {
  return (await fs.readdir(path.join(PUBLIC_DIR, "assets"))).filter(
    (name) => name.endsWith(".js") || name.endsWith(".css"),
  );
}

test("generated React index keeps local-only CSP and relative assets", async () => {
  const html = await readPublic("index.html");
  assert.match(html, /data-peer-root/);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /default-src 'self'/);
  assert.match(html, /script-src 'self'/);
  assert.match(html, /connect-src 'self'/);
  assert.match(html, /style-src 'self' 'unsafe-inline'/);
  assert.doesNotMatch(html, /\son[a-z]+=/i);
  assert.doesNotMatch(html, /(?:src|href)=["']https?:/i);

  const assets = [
    ...html.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g),
  ].map((match) => match[1]);
  assert.ok(assets.length >= 2);
  for (const asset of assets) {
    await fs.access(path.join(PUBLIC_DIR, asset));
  }
});

test("generated frontend has no external CDN or remote asset references", async () => {
  const html = await readPublic("index.html");
  const assets = await assetFiles();
  const css = (
    await Promise.all(
      assets
        .filter((name) => name.endsWith(".css"))
        .map((name) => readPublic(`assets/${name}`)),
    )
  ).join("\n");
  const js = (
    await Promise.all(
      assets
        .filter((name) => name.endsWith(".js"))
        .map((name) => readPublic(`assets/${name}`)),
    )
  ).join("\n");

  assert.doesNotMatch(css, /url\(\s*["']?https?:/i);
  assert.doesNotMatch(css, /@import\s+(?:url\()?["']?https?:/i);
  assert.doesNotMatch(
    `${html}\n${css}\n${js}`,
    /(?:unpkg|jsdelivr|cdnjs|fonts\.googleapis|use\.typekit)/i,
  );
  assert.doesNotMatch(html, /<link[^>]+https?:/i);
});

test("production bundle preserves the dashboard, SSE, deep-link and ops surface", async () => {
  const assets = await assetFiles();
  const js = (
    await Promise.all(
      assets
        .filter((name) => name.endsWith(".js"))
        .map((name) => readPublic(`assets/${name}`)),
    )
  ).join("\n");

  assert.match(js, /data-peer-board/);
  assert.match(js, /\/api\/events/);
  assert.match(js, /\/api\/topics\//);
  assert.match(js, /X-Peer-Dashboard-Op/);
  assert.match(js, /X-Requested-With/);
  assert.match(js, /peerDashboard/);
  assert.match(js, /onSelectTopic/);
  assert.match(js, /onRefreshOverview/);
  assert.equal((await fs.readdir(PUBLIC_DIR)).includes("view-model.mjs"), false);
  await assert.rejects(fs.access(path.join(PUBLIC_DIR, "app.js")));
});

test("web source uses the required stack and contains no external runtime URLs", async () => {
  async function collect(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const nested = await Promise.all(
      entries.map(async (entry) => {
        if (entry.name === "node_modules") return [];
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) return collect(fullPath);
        if (!/\.(?:ts|tsx|css|html)$/.test(entry.name)) return [];
        return [
          {
            path: fullPath,
            content: await fs.readFile(fullPath, "utf8"),
          },
        ];
      }),
    );
    return nested.flat();
  }
  const sources = await collect(path.join(ROOT, "web", "src"));
  const text = sources.map((source) => source.content).join("\n");
  for (const required of [
    "motion/react",
    "react-resizable-panels",
    "@dnd-kit/core",
    "@dnd-kit/sortable",
    "zustand",
    "lucide-react",
  ]) {
    assert.match(text, new RegExp(required.replace("/", "\\/")));
  }
  assert.doesNotMatch(
    text.replaceAll("http://127.0.0.1:8788", ""),
    /https?:\/\//i,
  );
});
