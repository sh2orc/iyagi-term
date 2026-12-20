import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { defineConfig, normalizePath, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { packCatalog } from "./src/i18n/catalog";
import { automationCatalog } from "./src/i18n/automationCatalog";
import { automationPageCatalog } from "./src/i18n/automationPageCatalog";

// 빌드에서는 원본 섹션과 병합 코드를 싣지 않고 키·언어별 문자열 배열만 내보낸다.
const catalogId = normalizePath(path.resolve(__dirname, "src/i18n/catalog.ts"));
const workbenchCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/workbenchCatalog.ts"));
const projectDialogCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/projectDialogCatalog.ts"));
const settingsPageCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/settingsPageCatalog.ts"));
const missionSetupCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/missionSetupCatalog.ts"));
const missionResultCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/missionResultCatalog.ts"));
const automationCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/automationCatalog.ts"));
const automationPageCatalogId = normalizePath(path.resolve(__dirname, "src/i18n/automationPageCatalog.ts"));
function packedMessages(): Plugin {
  return {
    name: "iyagi-packed-messages",
    apply: "build",
    load(id) {
      if (id === catalogId) {
        const keys = ["automation.ops.loading", "automation.provider.hint", "automation.provider.resumeHint"];
        const values = (lang: "ko" | "en") => keys.map(key => {
          const value = automationCatalog[lang][automationCatalog.keys.indexOf(key)];
          if (!value) throw new Error(`Missing mobile message: ${lang} ${key}`);
          return value;
        });
        const mobile = { keys, ko: values("ko"), en: values("en") };
        return `export const catalog = ${JSON.stringify(packCatalog("startup"))};
          export const startupAutomationCatalog = ${JSON.stringify(mobile)};`;
      }
      if (id === workbenchCatalogId) return `export const workbenchCatalog = ${JSON.stringify(packCatalog("workbench"))};`;
      if (id === projectDialogCatalogId) return `export const projectDialogCatalog = ${JSON.stringify(packCatalog("projectDialog"))};`;
      if (id === settingsPageCatalogId) return `export const settingsPageCatalog = ${JSON.stringify(packCatalog("settingsPage"))};`;
      if (id === missionSetupCatalogId) return `export const missionSetupCatalog = ${JSON.stringify(packCatalog("missionSetup"))};`;
      if (id === missionResultCatalogId) return `export const missionResultCatalog = ${JSON.stringify(packCatalog("missionPage"))};`;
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
          if (id === automationCatalogId || id === workbenchCatalogId) return "messages-workbench";
          // 두 첫 화면에서 쓰는 작은 모듈을 묶어 모바일 홈 CSS가 연결을 기다리지 않게 한다.
          if (/\/src\/features\/(hosts\/hostErrors|monitor\/statusStrings|missions\/clientAccess|visibleTicker)\.ts$/.test(id)) {
            return "sharedStatus";
          }
          // 모바일 홈과 공유하는 모듈이 데스크톱 세션 컨트롤러나 xterm을 끌어오지 않게 한다.
          if (id.endsWith("/src/features/terminal/xtermRuntime.ts") ||
              (id.includes("/node_modules/@xterm/") && !id.endsWith(".css"))) return "xterm";
          if (/\/node_modules\/(react|react-dom|scheduler|zustand|use-sync-external-store)\//.test(id)) return "react";
        },
      },
    },
  },
});
