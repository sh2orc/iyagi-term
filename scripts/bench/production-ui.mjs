// Run from the repository root. Never replace the user's dist build.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { build, preview } from "vite";

const outDir = await mkdtemp(join(tmpdir(), "iyagi-ui-"));
let server, browser;
try {
  const { output } = await build({ logLevel: "error", build: { outDir, emptyOutDir: false } });
  const target = output.find(asset => asset.type === "chunk" &&
    asset.moduleIds.some(id => id.endsWith("/src/features/missions/ResultImport.tsx")));
  if (!target?.moduleIds.some(id => id.endsWith("/src/features/missions/ResultReview.tsx"))) {
    throw new Error("Check the result UI chunk mapping before measuring");
  }
  server = await preview({ configFile: false, build: { outDir }, preview: { host: "127.0.0.1", port: 0 } });
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  const url = new URL(target.fileName, base).href;
  browser = await chromium.launch();
  console.log(process.version, browser.version(), target.fileName, Buffer.byteLength(target.code), target.exports);
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, locale: "ko-KR" });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.on("requestfailed", request => errors.push(request.url()));
    await page.addInitScript(() => {
      localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({ state: { custom: [], defaultProfileId: "powershell" }, version: 0 }));
      function check() {
        const tab = document.querySelector('[data-testid="new-tab-button"]');
        if (tab?.getBoundingClientRect().width) window.tabMs = performance.now();
        else requestAnimationFrame(check);
      }
      requestAnimationFrame(check);
    });
    await page.goto(base);
    await page.waitForFunction(() => window.tabMs && performance.getEntriesByName("first-contentful-paint").length, null, { timeout: 5000 });
    const sample = await page.evaluate(async url => {
      if (performance.getEntriesByName(url).length) throw new Error("Result chunk already loaded");
      const start = performance.now();
      await import(url);
      const ready = performance.now();
      const [resource] = performance.getEntriesByName(url);
      if (!resource?.transferSize || !resource.decodedBodySize) throw new Error("Missing cold request");
      const repeat = performance.now();
      await import(url);
      const cached = performance.now() - repeat;
      if (performance.getEntriesByName(url).length !== 1) throw new Error("Expected one result request");
      return {
        fcp: performance.getEntriesByName("first-contentful-paint")[0].startTime,
        tab: window.tabMs, request: resource.duration, module: ready - start,
        cached, bytes: resource.encodedBodySize, decoded: resource.decodedBodySize,
      };
    }, url);
    if (errors.length) throw new Error(errors.join("\n"));
    samples.push(sample);
    await page.close();
  }
  for (const key of Object.keys(samples[0])) {
    const values = samples.map(row => +row[key].toFixed(1));
    console.log(key, values.join(", "), "median", values.sort((a, b) => a - b)[Math.floor(values.length / 2)]);
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
