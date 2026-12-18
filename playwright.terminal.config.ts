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
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: `npm run dev:frontend -- --config scripts/vite.webgl.config.mjs --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
  },
});
