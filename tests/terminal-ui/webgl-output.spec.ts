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

test("배경색이 많은 화면을 지우면 배경 사각형 하나만 전송한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"] .xterm-screen canvas:not(.xterm-link-layer)').first()).toBeVisible();
  const sizes = await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const session = Object.values(useWorkbenchStore.getState().panes).find(p => p.sessionId)!.sessionId!;
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const gl = WebGL2RenderingContext.prototype;
    const original = gl.bufferData;
    const draw = gl.drawElementsInstanced;
    const pending = new Map<WebGL2RenderingContext, number>();
    const uploads = new Map<number, number>();
    gl.bufferData = new Proxy(original, {
      apply(target, ctx, args) {
        if (args[2] === ctx.DYNAMIC_DRAW && args[1] instanceof Float32Array) pending.set(ctx, args[1].byteLength);
        return Reflect.apply(target, ctx, args);
      },
    });
    gl.drawElementsInstanced = new Proxy(draw, {
      apply(target, ctx, args) {
        // 이전 프레임이 다시 그려져도 실제 사각형 개수에 맞는 전송만 측정한다.
        if (pending.has(ctx)) {
          uploads.set(args[4], pending.get(ctx)!);
          pending.delete(ctx);
        }
        return Reflect.apply(target, ctx, args);
      },
    });
    const send = async (text: string, rectangles: number) => {
      uploads.clear();
      client.emitProgramOutput(session, new TextEncoder().encode(text));
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline && !uploads.has(rectangles)) {
        await new Promise<number>(resolve => requestAnimationFrame(resolve));
      }
      return uploads.get(rectangles);
    };
    try {
      const clear = "\x1b[?25l\x1b[0m\x1b[2J\x1b[H";
      const dense = await send(clear + ("\x1b[41mA\x1b[42mB".repeat(20) + "\r\n").repeat(10), 401);
      return { dense, cleared: await send(clear, 1) };
    } finally {
      gl.bufferData = original;
      gl.drawElementsInstanced = draw;
    }
  });
  // 기본 배경 + 400개 셀에서 기본 배경만 남는다. 사각형당 float 8개.
  expect(sizes).toEqual({ dense: 401 * 32, cleared: 32 });
});
