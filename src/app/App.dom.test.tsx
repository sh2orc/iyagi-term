import { homeDir } from "@tauri-apps/api/path";
import { act, StrictMode } from "react";
import ReactDOM, { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { App } from "./App";
import { Workbench } from "./workbenchEntry";

vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn() }));
vi.mock("../features/bridge/ipc", async (original) => ({
  ...await original<typeof import("../features/bridge/ipc")>(),
  isTauri: () => true,
}));
vi.mock("../features/profiles/autoDiscovery", () => ({ autoConfigureDetectedProfiles: async () => {} }));
vi.mock("./Workbench", () => ({
  Workbench: vi.fn(({ home }: { home?: string }) => <main>{home}</main>),
}));
vi.mock("../features/mobile/MobileApp", () => ({ MobileApp: () => <main data-testid="mobile-layout" /> }));

it("retries a failed native home lookup and opens the workbench with the recovered path", async () => {
  let finishLookup!: (home: string) => void;
  const recovery = new Promise<string>((resolve) => { finishLookup = resolve; });
  vi.mocked(homeDir).mockRejectedValueOnce(new Error("lookup interrupted")).mockReturnValueOnce(recovery);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("lookup interrupted");
    expect(Workbench).not.toHaveBeenCalled();
    const retry = container.querySelector("button");
    expect(retry, "the startup error must offer an in-place retry").not.toBeNull();
    expect(retry!.textContent).toBe(t("app.startup.retry"));
    expect(document.getElementById(retry!.getAttribute("aria-describedby") ?? "")).toBe(container.querySelector('[role="alert"]'));

    await act(async () => retry!.click());
    expect(homeDir).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("app.startup.loadingHome"));
    expect(container.querySelector("button")).toBeNull();
    expect(Workbench).not.toHaveBeenCalled();

    await act(async () => finishLookup("/home/recovered"));
    expect(container.querySelector("main")?.textContent).toBe("/home/recovered");
    expect(homeDir).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("홈 폴더 재조회도 실패하면 재시도 버튼으로 초점을 돌려 다시 시작할 수 있다", async () => {
  let failRetry!: (reason: Error) => void;
  vi.mocked(homeDir).mockClear()
    .mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(new Promise<string>((_, reject) => { failRetry = reject; }))
    .mockResolvedValueOnce("/home/recovered");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App />));
    const retry = container.querySelector("button")!;
    retry.focus();
    await act(async () => retry.click());
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("app.startup.loadingHome"));
    expect(homeDir).toHaveBeenCalledTimes(2);

    await act(async () => failRetry(new Error("still offline")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("still offline");
    const nextRetry = container.querySelector("button")!;
    expect(nextRetry.textContent).toBe(t("app.startup.retry"));
    expect(document.activeElement === nextRetry).toBe(true);
    await act(async () => nextRetry.click());
    expect(homeDir).toHaveBeenCalledTimes(3);
    expect(container.querySelector("main")?.textContent).toBe("/home/recovered");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.mocked(homeDir).mockReset();
  }
});

it("홈 폴더 재조회가 바로 실패해도 Enter를 누른 채로 요청을 반복하지 않는다", async () => {
  vi.mocked(homeDir).mockClear()
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("still offline"))
    .mockResolvedValueOnce("/home/recovered");
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const enter = (repeat: boolean) => act(async () => {
    const target = document.activeElement!;
    const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
    // happy-dom에서 취소되지 않은 Enter의 기본 버튼 동작을 재현한다.
    if (target.dispatchEvent(event) && target instanceof HTMLButtonElement) target.click();
  });
  try {
    await act(async () => root.render(<App />));
    container.querySelector("button")!.focus();
    await enter(false);
    expect(homeDir).toHaveBeenCalledTimes(2);
    await enter(true);
    expect(homeDir).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("still offline");
    await enter(false);
    expect(homeDir).toHaveBeenCalledTimes(3);
    expect(container.querySelector("main")?.textContent).toBe("/home/recovered");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.mocked(homeDir).mockReset();
  }
});

it("글꼴 준비 중에도 홈 폴더 조회 오류를 알리고 재시도를 받는다", async () => {
  let finishFonts!: () => void;
  const fontsReady = new Promise<void>(resolve => { finishFonts = resolve; });
  vi.mocked(homeDir).mockClear().mockRejectedValueOnce(new Error("lookup interrupted")).mockResolvedValueOnce("/home/recovered");
  vi.mocked(Workbench).mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App loadFonts={() => fontsReady} />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("lookup interrupted");
    const retry = container.querySelector("button");
    expect(retry?.textContent).toBe(t("app.startup.retry"));
    await act(async () => retry!.click());
    expect(homeDir).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(Workbench).not.toHaveBeenCalled();
    await act(async () => finishFonts());
    expect(container.querySelector("main")?.textContent).toBe("/home/recovered");
  } finally {
    act(() => root.unmount());
  }
});

it("홈 조회 후 글꼴 준비가 지연되면 새로고침을 제공하고 늦게 완료돼도 정상 진입한다", async () => {
  vi.useFakeTimers();
  let finishFonts!: () => void;
  const fontsReady = new Promise<void>(resolve => { finishFonts = resolve; });
  vi.mocked(homeDir).mockClear().mockResolvedValueOnce("/home/ready");
  vi.mocked(Workbench).mockClear();
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App loadFonts={() => fontsReady} />));
    act(() => { vi.advanceTimersByTime(4_999); });
    expect(container.querySelector("button")).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(Workbench).not.toHaveBeenCalled();
    const button = container.querySelector("button");
    expect(button?.textContent).toBe(t("app.startup.reload"));
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toBe(t("app.startup.slowFonts"));
    expect(button?.getAttribute("aria-describedby")).toBe(status?.id);
    expect(reload).not.toHaveBeenCalled();
    button!.click();
    expect(reload).toHaveBeenCalledTimes(1);
    await act(async () => finishFonts());
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("main")?.textContent).toBe("/home/ready");
    expect(homeDir).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    reload.mockRestore();
    vi.useRealTimers();
  }
});

it("홈 폴더 조회가 지연되면 재시도를 제공하고 이전 요청의 늦은 응답은 무시한다", async () => {
  vi.useFakeTimers();
  let finishFirst!: (path: string) => void;
  let finishRetry!: (path: string) => void;
  vi.mocked(homeDir).mockClear()
    .mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { finishRetry = resolve; }));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App />));
    expect(container.querySelector("button")).toBeNull();
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("app.startup.slowHome"));
    const retry = container.querySelector("button");
    expect(retry?.textContent).toBe(t("app.startup.retry"));
    expect(document.getElementById(retry!.getAttribute("aria-describedby") ?? "")).toBe(container.querySelector('[role="status"]'));
    expect(homeDir).toHaveBeenCalledTimes(1);
    await act(async () => retry!.click());
    expect(homeDir).toHaveBeenCalledTimes(2);
    expect(container.querySelector("button")).toBeNull();
    await act(async () => finishFirst("/home/stale"));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("app.startup.loadingHome"));
    await act(async () => finishRetry("/home/current"));
    expect(container.querySelector("main")?.textContent).toBe("/home/current");
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});

it("keeps the open automation workbench through portrait rotation until the user leaves", async () => {
  const oldWidth = window.innerWidth;
  const state = useWorkbenchStore.getState();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  vi.mocked(homeDir).mockResolvedValue("/home/test");
  try {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 844 });
    await act(async () => root.render(<App />));
    act(() => state.openAutomation());
    const workbench = container.querySelector("main");
    expect(workbench?.textContent).toBe("/home/test");
    await act(async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector("main")).toBe(workbench);
    await act(async () => state.setPage("terminal"));
    expect(container.querySelector('[data-testid="mobile-layout"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(state, true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: oldWidth });
    container.remove();
  }
});

it("시작 중 StrictMode 효과 재실행과 화면 폭 전환에도 진행 중인 홈 폴더 조회를 한 번만 요청한다", async () => {
  const oldWidth = window.innerWidth;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let finish!: (path: string) => void;
  vi.mocked(homeDir).mockClear().mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const resize = (width: number) => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    window.dispatchEvent(new Event("resize"));
  };
  try {
    resize(900);
    await act(async () => root.render(<StrictMode><App /></StrictMode>));
    await act(async () => resize(600));
    expect(container.querySelector('[data-testid="mobile-layout"]')).not.toBeNull();
    await act(async () => resize(900));
    expect(homeDir).toHaveBeenCalledTimes(1);
    await act(async () => finish("/home/ready"));
    expect(container.querySelector("main")?.textContent).toBe("/home/ready");
  } finally {
    act(() => root.unmount());
    Object.defineProperty(window, "innerWidth", { configurable: true, value: oldWidth });
    container.remove();
    vi.mocked(homeDir).mockReset();
  }
});

it("화면 폭을 바꿔도 첫 홈 폴더 조회의 5초 지연 안내와 재시도 버튼을 유지한다", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const oldWidth = window.innerWidth;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const resize = (width: number) => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    window.dispatchEvent(new Event("resize"));
  };
  vi.mocked(homeDir).mockClear().mockReturnValueOnce(new Promise<string>(() => {}));
  try {
    resize(900);
    await act(async () => root.render(<App />));
    act(() => { vi.advanceTimersByTime(4_000); });
    await act(async () => resize(600));
    act(() => { vi.advanceTimersByTime(500); });
    await act(async () => resize(900));
    expect(container.querySelector("button")).toBeNull();
    act(() => { vi.advanceTimersByTime(500); });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("app.startup.slowHome"));
    await act(async () => resize(600));
    await act(async () => resize(900));
    expect(container.querySelector("button")?.textContent).toBe(t("app.startup.retry"));
    expect(homeDir).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    Object.defineProperty(window, "innerWidth", { configurable: true, value: oldWidth });
    container.remove();
    vi.useRealTimers();
  }
});

it("switches layouts only when resizing across the 600px boundary", async () => {
  const oldWidth = window.innerWidth;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  vi.mocked(homeDir).mockResolvedValue("/home/test");
  try {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 600 });
    await act(async () => root.render(<App />));
    expect(container.querySelector('[data-testid="mobile-layout"]')).not.toBeNull();
    await act(async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 601 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector('[data-testid="mobile-layout"]')).toBeNull();
    expect(container.querySelector("main")?.textContent).toBe("/home/test");
    const workbenchCalls = vi.mocked(Workbench).mock.calls.length;
    await act(async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 900 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(vi.mocked(Workbench)).toHaveBeenCalledTimes(workbenchCalls);
    await act(async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 600 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector('[data-testid="mobile-layout"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    Object.defineProperty(window, "innerWidth", { configurable: true, value: oldWidth });
    container.remove();
  }
});

it("offers a reload when the workbench fails to render", async () => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(homeDir).mockResolvedValue("/home/test");
  const renderWorkbench = vi.mocked(Workbench).getMockImplementation()!;
  vi.mocked(Workbench).mockImplementation(() => { throw new Error("workbench render failed"); });
  try {
    await act(async () => root.render(<App />));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(t("app.startup.renderError"));
    const button = container.querySelector("button");
    expect(button?.textContent).toBe(t("app.startup.reload"));
    expect(document.activeElement).toBe(button);
    expect(document.getElementById(button!.getAttribute("aria-describedby") ?? "")).toBe(alert);
    expect(reload).not.toHaveBeenCalled();
    button!.click();
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    vi.mocked(Workbench).mockImplementation(renderWorkbench);
    log.mockRestore();
    reload.mockRestore();
    act(() => root.unmount());
    container.remove();
  }
});

it("overlaps native home lookup with font loading but waits for both weights before mounting the workbench", async () => {
  vi.useFakeTimers();
  const container = document.body.appendChild(document.createElement("div"));
  container.id = "root";
  const root = createRoot(container);
  const create = vi.spyOn(ReactDOM, "createRoot").mockReturnValue(root);
  const fonts = Object.getOwnPropertyDescriptor(document, "fonts");
  const load = vi.fn((font: string) => new Promise(resolve =>
    setTimeout(() => resolve([]), font.startsWith("bold") ? 150 : 80)));
  Object.defineProperty(document, "fonts", { configurable: true, value: { load } });
  vi.mocked(homeDir).mockClear().mockImplementation(() =>
    new Promise(resolve => setTimeout(() => resolve("/home/start"), 100)));
  vi.mocked(Workbench).mockClear();
  try {
    await act(async () => { await import("../main"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(149); });
    expect(load).toHaveBeenCalledTimes(2);
    expect(Workbench).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(homeDir).toHaveBeenCalledTimes(1);
    expect(container.querySelector("main")?.textContent).toBe("/home/start");
  } finally {
    act(() => root.unmount());
    create.mockRestore();
    if (fonts) Object.defineProperty(document, "fonts", fonts);
    else Reflect.deleteProperty(document, "fonts");
    container.remove();
    vi.useRealTimers();
  }
});
