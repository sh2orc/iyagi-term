import { defineConfig } from "@playwright/test";

// A concurrent Playwright run can shut down its Vite server while this run
// is still navigating. Give each runner its own port and pass it to workers.
process.env.IYAGI_TERMINAL_TEST_PORT ??= String(16000 + process.pid % 16000);
const port = Number(process.env.IYAGI_TERMINAL_TEST_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid terminal test port");
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: "./tests/terminal-ui",
  globalSetup: "./tests/terminal-ui/daemonSetup.ts",
  workers: 1,
  timeout: 30_000,
  outputDir: "./node_modules/.cache/terminal-ui",
  use: { baseURL, viewport: { width: 1200, height: 800 } },
  projects: [
    // Playwright's WebKit reports macOS on every host. Chromium must too: as Linux the app offers only
    // bash and never opens the shell choice that many specs start from.
    { name: "chromium", use: { browserName: "chromium", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: `npm run dev:frontend -- --config scripts/vite.webgl.config.mjs --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
