import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { defineConfig, normalizePath, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { catalog } from "./src/i18n/catalog";
import { automationCatalog } from "./src/i18n/automationCatalog";
import { automationPageCatalog } from "./src/i18n/automationPageCatalog";

// 빌드에서는 원본 섹션과 병합 코드를 싣지 않고 키·언어별 문자열 배열만 내보낸다.
const catalogId = normalizePath(path.resolve(__dirname, "src/i18n/catalog.ts"));
const automationCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/automationCatalog.ts"));
const automationPageCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/automationPageCatalog.ts"));
function packedMessages(): Plugin {
  return {
    name: "iyagi-packed-messages",
    apply: "build",
    load(id) {
      if (id === catalogId) return `export const catalog = ${JSON.stringify(catalog)};`;
      if (id === automationCatalogId) return `export const automationCatalog = ${JSON.stringify(automationCatalog)};`;
      if (id === automationPageCatalogId) return `export const automationPageCatalog = ${JSON.stringify(automationPageCatalog)};`;
    },
  };
}

/**
 * 개발 전용: WKWebView IME 이벤트 트레이스(window.__imeEvents)를 HMR 소켓으로
 * 받아 파일에 덧붙인다 — 인스펙터 없이 실제 이벤트 순서를 확정하기 위함.
 * 경로: node_modules/.cache/iyagi-ime-trace.log
 */
function imeTracePlugin(): Plugin {
  return {
    name: "iyagi-ime-trace",
    apply: "serve",
    configureServer(server) {
      const file = path.join(server.config.root, "node_modules/.cache/iyagi-ime-trace.log");
      mkdirSync(path.dirname(file), { recursive: true });
      server.ws.on("iyagi:ime-trace", (data: { lines?: unknown }) => {
        if (Array.isArray(data?.lines)) appendFileSync(file, `${data.lines.join("\n")}\n`);
      });
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), imeTracePlugin(), packedMessages()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    // A Playwright page and its direct imports must see the same store
    // instance even when a source file changes during a long test run.
    watch: process.env.IYAGI_TERMINAL_TEST_PORT ? null : {
      // Native build products and nested agent worktrees are not web assets.
      // Walking them during Rust builds can starve the dev server's event
      // loop, delaying HMR and the running WKWebView for seconds at a time.
      ignored: ["**/target/**", "**/src-tauri/binaries/**", "**/.claude/**",
        "**/.omc/**", "**/.omo/**", "**/.sisyphus/**", "**/releases/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_"],
  build: {
    target: "es2022",
    minify: "esbuild",
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // 화면을 고쳐도 대용량 라이브러리와 사전의 콘텐츠 해시를 유지한다.
          if (id === catalogId) return "messages";
          if (id === automationCatalogId) return "messages-automation";
          if (id.includes("/node_modules/@xterm/") && !id.endsWith(".css")) return "xterm";
          if (/\/node_modules\/(react|react-dom|scheduler|zustand|use-sync-external-store)\//.test(id)) return "react";
          // 컨트롤러와 공유 의존성을 묶어 지연 로드 화면에서 진입점으로의 의존을 줄인다.
          if (id.endsWith("/src/features/terminal/sessionController.ts")) return "session";
        },
      },
    },
  },
});
