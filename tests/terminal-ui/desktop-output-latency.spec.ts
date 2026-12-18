import { expect, test } from "@playwright/test";

interface OutputProbe {
  timing: { start: number; end: number; key: number; sent: number; render: number; input: string; bytes: number };
  stream(): Promise<void>;
}

test("Windows 터미널 60 KiB 연속 출력 중 키 전송과 에코 표시 시점을 측정한다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "합성 프레임의 타임스탬프는 Chromium CDP에서 수집한다.");
  await page.goto("/");
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { TerminalRegistry } = await load("/src/features/terminal/registry.ts");
    const { SessionPipeline } = await load("/src/features/terminal/pipeline.ts");
    const setup = await load("/src/features/terminal/xtermSetup.ts");
    document.body.innerHTML = '<div id="host" style="width:800px;height:500px"></div>';
    const registry = new TerminalRegistry({
      createTerminal: setup.createDefaultTerminalFactory({ platform: "windows" }),
      createFitAddon: setup.createDefaultFitAddon,
    });
    await registry.prepareTerminal();
    const entry = registry.acquire("view");
    const terminal = entry.terminal;
    const now = () => performance.timeOrigin + performance.now();
    const timing: OutputProbe["timing"] = { start: 0, end: 0, key: 0, sent: 0, render: 0, input: "", bytes: 0 };
    let seq = 0;
    const output = (text: string) => pipeline.handleOutput({
      session_id: "s", epoch: "e", seq: String(++seq), kind: "output",
      data_b64: btoa(text), raw_len: text.length,
    });
    const chunk = "a".repeat(4096);
    const client = {
      sessionAttach: async () => ({ epoch: "e", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24 }),
      sessionAck() {},
      sessionInput: async ({ input_id, data_b64 }: { input_id: string; data_b64: string }) => {
        timing.sent = now();
        const key = atob(data_b64);
        timing.input += key;
        // 에코 한 칸만 고유한 배경색으로 표시하고 다음 줄에서 출력을 이어간다.
        output("\r\n\x1b[48;2;17;237;113m" + key + "\x1b[0m\r\n");
        return { input_id, accepted_bytes: key.length };
      },
    };
    const pipeline = new SessionPipeline({ client, terminal, sessionId: "s", viewId: "view", outputCoalesceMs: 32 });
    await pipeline.attach();
    entry.mount(document.getElementById("host"));
    terminal.focus();
    await document.fonts.ready;
    document.addEventListener("keydown", () => { timing.key = now(); }, { capture: true, once: true });
    terminal.onRender(() => {
      if (!timing.render && terminal.element.querySelector(".xterm-rows")?.textContent.includes("j")) timing.render = now();
    });
    // 뒤따르는 진행률 출력은 같은 줄을 갱신해 에코가 화면 밖으로 밀리지 않게 한다.
    const progress = ("b".repeat(63) + "\r").repeat(64);
    const probe: OutputProbe = {
      timing,
      stream: () => new Promise<void>(resolve => {
        timing.start = now();
        let i = 0;
        const emit = () => {
          const text = i === 0 ? "\x1b[?25l" + chunk.slice(6) : i < 8 ? chunk : progress;
          output(text);
          timing.bytes += text.length;
          if (++i === 8) resolve();
          if (i < 15) setTimeout(emit, 4);
          else timing.end = now();
        };
        emit();
      }),
    };
    Object.assign(window, { probe });
  });

  const cdp = await page.context().newCDPSession(page);
  const frames: { time: number; data: string }[] = [];
  const frameAcks: Promise<unknown>[] = [];
  const onFrame = ({ sessionId, data, metadata }: {
    sessionId: number; data: string; metadata: { timestamp?: number };
  }) => {
    frameAcks.push(cdp.send("Page.screencastFrameAck", { sessionId }));
    if (metadata.timestamp) frames.push({ time: metadata.timestamp * 1000, data });
  };
  cdp.on("Page.screencastFrame", onFrame);
  await cdp.send("Page.startScreencast", { format: "png" });
  await page.evaluate(() => Reflect.get(window, "probe").stream());
  await page.keyboard.press("j");
  await expect(page.locator(".xterm-rows")).toContainText("j");
  await page.waitForFunction(() => Reflect.get(window, "probe").timing.end > 0);
  const timing: OutputProbe["timing"] = await page.evaluate(() => Reflect.get(window, "probe").timing);
  expect(timing.key).toBeGreaterThan(timing.start);
  expect(timing.sent).toBeLessThan(timing.end);
  expect(timing.input).toBe("j");
  expect(timing.bytes).toBe(60 * 1024);
  expect(timing.sent).toBeGreaterThanOrEqual(timing.key);
  expect(timing.render).toBeGreaterThanOrEqual(timing.sent);
  // onRender는 DOM 변경 시점이다. 합성 결과에 실제 에코 색이 나타난 첫 프레임을 찾는다.
  let paint = 0;
  let index = 0;
  await expect.poll(async () => {
    while (index < frames.length) {
      const { time, data } = frames[index++];
      if (time < timing.key) continue;
      const visible = await page.evaluate(async data => {
        const image = new Image();
        image.src = "data:image/png;base64," + data;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] === 17 && pixels[i + 1] === 237 && pixels[i + 2] === 113) return true;
        }
        return false;
      }, data);
      if (visible) { paint = time; return true; }
    }
    return false;
  }).toBe(true);
  await cdp.send("Page.stopScreencast");
  // 캡처 중지 직전 도착한 프레임의 ACK까지 마친 뒤 세션을 분리한다.
  cdp.off("Page.screencastFrame", onFrame);
  await Promise.all(frameAcks);
  await cdp.detach();
  console.log("ms", {
    streamDuration: timing.end - timing.start, startToKey: timing.key - timing.start, keyToSend: timing.sent - timing.key,
    keyToRender: timing.render - timing.key, keyToFrame: paint - timing.key, startToFrame: paint - timing.start,
  });
});
