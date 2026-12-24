// [INPUT]: 依赖 vite/vitest、@vitejs/plugin-react 与 @tailwindcss/vite
// [OUTPUT]: 导出 Vite 构建配置（相对路径资产、../public 产物输出、vendor 分包）与 Vitest JSDOM 测试环境配置
// [POS]: dashboard/web 的前端工程构建与单测配置入口
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  server: {
    port: 5179,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8788",
        changeOrigin: false,
      },
    },
    fs: {
      allow: [fileURLToPath(new URL("..", import.meta.url))],
    },
  },
  build: {
    outDir: fileURLToPath(new URL("../public", import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) {
            return "vendor-react";
          }
          if (
            /node_modules\/(motion|framer-motion|motion-dom|motion-utils)\//.test(
              id,
            )
          ) {
            return "vendor-motion";
          }
          if (/node_modules\/@dnd-kit\//.test(id)) {
            return "vendor-dnd";
          }
          if (
            /node_modules\/(react-resizable-panels|tailwind-merge|zustand|clsx)\//.test(
              id,
            )
          ) {
            return "vendor-ui";
          }
          return undefined;
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    environmentOptions: {
      jsdom: {
        url: "http://localhost/",
      },
    },
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
