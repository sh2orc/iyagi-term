import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

test("WebGL 출력에서 빈 도형을 제외해도 한글과 밑줄 공백의 열 위치를 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"] .xterm-screen canvas:not(.xterm-link-layer)').first()).toBeVisible();
  const result = await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const session = Object.values(useWorkbenchStore.getState().panes).find(p => p.sessionId)!.sessionId!;
    const gl = WebGL2RenderingContext.prototype;
    const original = gl.bufferData;
    let columns: number[] = [];
    try {
      gl.bufferData = new Proxy(original, {
        apply(target, ctx, args) {
          const data = args[1];
          if (args[2] === ctx.STREAM_DRAW && data instanceof Float32Array) {
            // GlyphRenderer의 셀당 float 11개 중 a_cellpos.x는 9번째 오프셋이다.
            columns = [];
            for (let i = 0; i < data.length; i += 11) columns.push(data[i + 9]);
          }
          return Reflect.apply(target, ctx, args);
        },
      });
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const output = "build step    완료\r\n".repeat(3000) + "\x1b[?25l\x1b[2J\x1b[HA   한\x1b[4m \x1b[0mZ";
      client.emitProgramOutput(session, new TextEncoder().encode(output));
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline) {
        await new Promise<number>(resolve => requestAnimationFrame(resolve));
        if (columns.length === 4) break;
      }
      return columns;
    } finally {
      gl.bufferData = original;
    }
  });
  // A(0), 한(4~5), 밑줄 공백(6), Z(7). 좌표는 열 수로 나뉘어 저장된다.
  expect(result).toHaveLength(4);
  expect(result.map(x => Math.round(7 * x / result[3]))).toEqual([0, 4, 6, 7]);
});
