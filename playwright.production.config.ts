import { defineConfig } from "@playwright/test";

/**
 * 프로덕션 청크 시험: `vite build`가 만든 실제 청크(문구 사전 분할 포함)를 `vite preview`로 열어 본다.
 * 실행: npx playwright test --config playwright.production.config.ts
 *
 * 브라우저 미리보기의 mock 데몬(window.__mockDaemon)이 남도록 NODE_ENV=development로 빌드한다.
 * 이때 늘어나는 청크는 mock 데몬 둘뿐이고, 화면별 문구 사전의 배치는 프로덕션 빌드와 같다.
 * 결과물은 배포용 dist/가 아니라 캐시 폴더에 둔다.
 */
const outDir = "node_modules/.cache/production-ui/dist";

export default defineConfig({
  testDir: "./tests/production-ui",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  outputDir: "./node_modules/.cache/production-ui/results",
  use: {
    baseURL: "http://localhost:5185",
    viewport: { width: 1440, height: 900 },
    trace: "off",
  },
  webServer: {
    command: `npx vite build --outDir ${outDir} --emptyOutDir --logLevel warn && npx vite preview --outDir ${outDir} --port 5185 --strictPort`,
    env: { NODE_ENV: "development" },
    url: "http://localhost:5185",
    // 지금 작업 트리로 매번 다시 빌드한다.
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
