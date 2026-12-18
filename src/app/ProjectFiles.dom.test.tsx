import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../i18n";
import { listFiles, readFile, readFileDraft, saveFile, writeFileDraft } from "../store/projectFiles";
import type { TerminalProjects } from "../store/terminalProjects";
import type { SessionController } from "../features/terminal/sessionController";
import { ControllerContext } from "./controllerContext";
import { ProjectDialog } from "./ProjectDialog";
import { ProjectFiles } from "./ProjectFiles";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function editor() {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const host = document.createElement("div");
  const root = createRoot(host);
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name);
  const body = () => host.querySelector("textarea")!;
  async function settle() {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      const status = host.querySelector('[role="status"]')?.textContent;
      expect(status).not.toBe(t("project.loading"));
      expect(status).not.toBe(t("project.filesLoading"));
      if (status) expect(host.querySelector("button:not([disabled])")).not.toBeNull();
    });
  }
  async function open(id: string) {
    act(() => root.render(null));
    // Recreate the controller too, so a session-only cache cannot satisfy recovery.
    const projects = { name: "Project" } as TerminalProjects;
    act(() => root.render(<ProjectFiles key={id} projects={projects} id={id} />));
    const details = host.querySelector("details")!;
    act(() => { details.open = true; });
    await settle();
  }
  async function click(name: string) {
    act(() => button(name)!.click());
    await settle();
  }
  function type(value: string, field: HTMLInputElement | HTMLTextAreaElement = body()) {
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  return { open, click, type, host, body, button, settle, close: () => act(() => root.unmount()) };
}

it.each([
  ["ko", "브라우저 프로필", "다시 방문", "셸 디렉터리와 동기화되지", "새로고침", "프로젝트별 자동 저장 초안"],
  ["en", "browser profile", "next visit", "do not sync to the shell directory", "after a reload", "one autosaved draft per project"],
] as const)("%s 파일 목록과 편집 화면에서 저장 범위와 유지 조건을 안내한다", async (language, ...phrases) => {
  const previous = useI18nStore.getState().language;
  const ui = editor();
  try {
    useI18nStore.setState({ language });
    await ui.open("a");
    const help = () => ui.host.querySelector("summary + small")?.textContent;
    for (const phrase of phrases) expect(help()).toContain(phrase);
    await ui.click(t("project.fileNew"));
    expect(help()).toBe(t("project.filesHelp"));
  } finally {
    ui.close();
    useI18nStore.setState({ language: previous });
  }
});

it("새 파일을 저장하고 본문을 수정한 뒤 다시 열면 마지막 저장 내용이 보인다", async () => {
  const ui = editor();
  try {
    await ui.open("a");
    await ui.click(t("project.fileNew"));
    ui.type("note.txt", ui.host.querySelector("input")!);
    await ui.click(t("project.fileSave"));
    await ui.click("note.txt");
    expect(ui.body().value).toBe("");
    const text = "  첫 줄\n둘째 줄 🌱\n";
    ui.type(text);
    act(() => { ui.body().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ctrlKey: true, key: "s" })); });
    await ui.settle();
    expect(ui.host.textContent).toContain(t("project.fileSaved", { name: "note.txt" }));
    await ui.open("a");
    await ui.click("note.txt");
    expect(ui.body().value).toBe(text);
  } finally { ui.close(); }
});

it("저장 실패 후 초안과 원본을 보존하고 다시 열어 저장하면 다른 파일도 목록에 남는다", async () => {
  const ui = editor();
  try {
    await saveFile("a", "note", "original");
    await saveFile("a", "other", "");
    await ui.open("a");
    await ui.click("note");
    ui.type("retry");
    expect(await readFileDraft("a")).toEqual({ name: "note", text: "retry", original: "original" });
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      this.transaction.abort();
      return request;
    });
    await ui.click(t("project.fileSave"));
    expect(ui.host.querySelector('[role="alert"]')?.getAttribute("aria-label")).toBe(t("project.fileError"));
    expect(ui.host.querySelector('[role="alert"]')?.textContent).toBe(t("project.fileSaveFailed"));
    expect(ui.body().value).toBe("retry");
    expect(await readFile("a", "note")).toBe("original");
    await ui.open("a");
    expect(ui.body().value).toBe("retry");
    await ui.click(t("project.fileSave"));
    expect(ui.button("other")).toBeDefined();
    expect(await readFile("a", "note")).toBe("retry");
    expect(await readFileDraft("a")).toBeUndefined();
  } finally { ui.close(); }
});

it("새 파일의 중복 이름 경고는 본문이나 앞뒤 공백만 바꿔도 유지하고 이름을 고치면 해제한다", async () => {
  const ui = editor();
  try {
    await saveFile("a", "note.txt", "original");
    await ui.open("a");
    await ui.click(t("project.fileNew"));
    const name = ui.host.querySelector("input")!;
    ui.type("note.txt", name);
    await ui.click(t("project.fileSave"));
    const alert = ui.host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(t("project.fileExists"));
    ui.type("new text");
    expect(ui.host.querySelector('[role="alert"]')).toBe(alert);
    ui.type(" note.txt ", name);
    expect(ui.host.querySelector('[role="alert"]')).toBe(alert);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(alert.id).toBeTruthy();
    expect(name.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);

    ui.type("copy.txt", name);
    expect(ui.host.querySelector('[role="alert"]')).toBeNull();
    expect(name.getAttribute("aria-invalid")).toBe("false");
    expect(name.getAttribute("aria-describedby")).toBe("file-name-help");
    await ui.click(t("project.fileSave"));
    expect(await readFile("a", "note.txt")).toBe("original");
    expect(await readFile("a", "copy.txt")).toBe("new text");
  } finally { ui.close(); }
});

it("원본 변경으로 저장이 막히면 본문을 더 편집해도 경고를 유지하고 저장 성공 후 해제한다", async () => {
  const ui = editor();
  try {
    await saveFile("a", "note.txt", "original");
    await ui.open("a");
    await ui.click("note.txt");
    ui.type("local");
    await saveFile("a", "note.txt", "external", "original");
    await ui.click(t("project.fileSave"));
    const alert = ui.host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(t("project.fileChanged"));

    ui.type("local edits");
    expect(ui.host.querySelector('[role="alert"]')).toBe(alert);
    expect(ui.body().value).toBe("local edits");
    expect(await readFile("a", "note.txt")).toBe("external");

    await saveFile("a", "note.txt", "original", "external");
    await ui.click(t("project.fileSave"));
    expect(ui.host.querySelector('[role="alert"]')).toBeNull();
    expect(ui.host.querySelector('[role="status"]')?.textContent).toBe(t("project.fileSaved", { name: "note.txt" }));
    expect(await readFile("a", "note.txt")).toBe("local edits");
  } finally { ui.close(); }
});

it.each(["ko", "en"] as const)("%s 저장 충돌 후 복원된 초안을 복사하고 안내된 버튼으로 최신 원본을 다시 연다", async language => {
  const previous = useI18nStore.getState().language;
  const ui = editor();
  try {
    useI18nStore.setState({ language });
    await saveFile("a", "note.txt", "original");
    await ui.open("a");
    await ui.click("note.txt");
    ui.type("local edits");
    await saveFile("a", "note.txt", "external", "original");
    await ui.click(t("project.fileSave"));
    expect(ui.body().value).toBe("local edits");

    // 창을 다시 열기만 하면 같은 초안이 복원되어 충돌이 반복된다.
    await ui.open("a");
    expect(ui.body().value).toBe("local edits");
    expect(ui.button("note.txt")).toBeUndefined();
    await ui.click(t("project.fileSave"));
    const message = ui.host.querySelector('[role="alert"]')!.textContent!;
    expect(message).toContain(language === "ko" ? "복사" : "Copy");
    expect(message).toContain(t("project.fileDiscard"));
    const copy = ui.body().value;
    await ui.click(t("project.fileDiscard"));
    await ui.click("note.txt");
    expect(ui.body().value).toBe("external");
    ui.type(ui.body().value + "\n" + copy);
    await ui.click(t("project.fileSave"));
    expect(await readFile("a", "note.txt")).toBe("external\nlocal edits");
    expect(await readFileDraft("a")).toBeUndefined();
  } finally {
    ui.close();
    useI18nStore.setState({ language: previous });
  }
});

it("프로젝트별로 파일 목록, 같은 이름의 본문과 충돌한 초안을 분리한다", async () => {
  const ui = editor();
  try {
    await saveFile("a", "note", "A");
    await saveFile("a", "private", "");
    await saveFile("ab", "note", "B");
    await ui.open("a");
    await ui.click("note");
    ui.type("draft A");
    await saveFile("a", "note", "new A", "A");
    await ui.click(t("project.fileSave"));
    expect(ui.host.textContent).toContain(t("project.fileChanged"));
    await ui.open("ab");
    expect(await listFiles("ab")).toEqual(["note"]);
    await ui.click("note");
    expect(ui.body().value).toBe("B");
    ui.type("new B");
    await ui.click(t("project.fileSave"));
    await ui.open("a");
    expect(ui.body().value).toBe("draft A");
    expect(await readFile("a", "note")).toBe("new A");
    expect(await readFile("ab", "note")).toBe("new B");
  } finally { ui.close(); }
});

it("저장 직후 목록만 실패하면 저장 성공과 읽기 오류를 구분하고 파일을 다시 열 수 있다", async () => {
  const ui = editor();
  try {
    await ui.open("a");
    await ui.click(t("project.fileNew"));
    ui.type("note", ui.host.querySelector("input")!);
    ui.type("saved");
    vi.spyOn(IDBObjectStore.prototype, "getAllKeys").mockImplementationOnce(() => { throw new Error("read"); });
    await ui.click(t("project.fileSave"));
    expect(ui.host.textContent).toContain(t("project.fileSaved", { name: "note" }));
    expect(ui.host.querySelector('[role="alert"]')?.textContent).toBe(t("project.fileReadFailed"));
    await ui.click("note");
    expect(ui.body().value).toBe("saved");
  } finally { ui.close(); }
});

function warnsOnUnload() {
  return !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

it("새로고침 후 두 프로젝트의 새 파일 초안을 각각 복구하고 저장과 버리기로 정리한다", async () => {
  const ui = editor();
  try {
    const open = vi.spyOn(indexedDB, "open");
    for (const id of ["a", "ab"]) {
      await ui.open(id);
      await ui.click(t("project.fileNew"));
      ui.type(" note.txt ", ui.host.querySelector("input")!);
      ui.type("first");
      ui.type(id + " 한글\n");
      expect(warnsOnUnload()).toBe(true);
      expect(await listFiles(id)).toEqual([]);
      expect(warnsOnUnload()).toBe(false);
    }
    // Typing must not queue a fresh database open before each draft write.
    expect(open).toHaveBeenCalledTimes(1);
    await ui.open("a");
    expect(ui.host.querySelector("input")?.value).toBe(" note.txt ");
    expect(ui.body().value).toBe("a 한글\n");
    await ui.click(t("project.fileSave"));
    expect(await readFile("a", "note.txt")).toBe("a 한글\n");
    expect(await readFileDraft("a")).toBeUndefined();
    await ui.open("ab");
    expect(ui.body().value).toBe("ab 한글\n");
    await ui.click(t("project.fileDiscard"));
    await ui.open("ab");
    expect(ui.body()).toBeNull();
    expect(await readFileDraft("ab")).toBeUndefined();
    expect(await listFiles("ab")).toEqual([]);
  } finally { ui.close(); }
});

it("자동 저장이 실패해도 편집을 유지하고 직접 저장하면 이전 초안까지 정리한다", async () => {
  const ui = editor();
  try {
    await ui.open("a");
    await ui.click(t("project.fileNew"));
    ui.type("note", ui.host.querySelector("input")!);
    expect((await readFileDraft("a"))?.name).toBe("note");
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => { throw new Error("quota"); });
    ui.type("latest");
    await ui.settle();
    expect(ui.host.querySelector('[role="alert"]')?.getAttribute("aria-label")).toBe(t("project.fileDraftError"));
    expect(ui.host.textContent).toContain(t("project.fileDraftFailed"));
    expect(ui.body().value).toBe("latest");
    await ui.click(t("project.fileSave"));
    expect(await readFile("a", "note")).toBe("latest");
    expect(await readFileDraft("a")).toBeUndefined();
  } finally { ui.close(); }
});

it("다른 창에서 갱신한 초안은 이전 창의 파일 저장으로 지우지 않는다", async () => {
  const ui = editor();
  try {
    await ui.open("a");
    await ui.click(t("project.fileNew"));
    ui.type("note", ui.host.querySelector("input")!);
    ui.type("first");
    const newer = { name: "note", text: "second" };
    await writeFileDraft("a", newer);
    await ui.click(t("project.fileSave"));
    expect(await readFile("a", "note")).toBe("first");
    expect(await readFileDraft("a")).toEqual(newer);
  } finally { ui.close(); }
});

it.each(["ko", "en"] as const)("%s 목록 재시도 중에는 빈 상태를 숨기고 결과에 따라 초점을 복구한다", async language => {
  const previous = useI18nStore.getState().language;
  const ui = editor();
  document.body.appendChild(ui.host);
  try {
    useI18nStore.setState({ language });
    const keys = vi.spyOn(IDBObjectStore.prototype, "getAllKeys");
    const fail = () => keys.mockImplementationOnce(() => { throw new Error("read"); });
    fail();
    await ui.open("a");
    const status = () => ui.host.querySelector('[role="status"]')!.textContent;
    const retry = async () => {
      const button = ui.button(t("app.startup.retry"))!;
      button.focus();
      act(() => button.click());
      expect(status()).toBe(t("project.filesLoading"));
      expect(ui.button(t("project.fileNew"))?.disabled).toBe(true);
      await ui.settle();
    };
    expect(ui.host.querySelector('[role="alert"]')?.textContent).toBe(t("project.fileReadFailed"));
    expect(status()).toBe("");
    fail();
    await retry();
    expect(document.activeElement).toBe(ui.button(t("app.startup.retry")));
    await retry();
    expect(status()).toBe(t("project.filesEmpty"));
    expect(ui.host.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(ui.button(t("project.fileNew")));

    await saveFile("a", "note.txt", "hello");
    fail();
    await ui.open("a");
    await retry();
    expect(status()).toBe("");
    expect(document.activeElement).toBe(ui.button("note.txt"));
  } finally {
    ui.close();
    ui.host.remove();
    useI18nStore.setState({ language: previous });
  }
});

it("파일 열기 실패 후 재시도하면 선택한 파일의 본문으로 돌아간다", async () => {
  const ui = editor();
  document.body.appendChild(ui.host);
  try {
    await saveFile("a", "alpha.txt", "other");
    await saveFile("a", "note.txt", "requested");
    await ui.open("a");
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementationOnce(() => { throw new Error("read"); });
    await ui.click("note.txt");
    expect(ui.host.querySelector('[role="alert"]')?.textContent).toBe(t("project.fileReadFailed"));
    ui.button(t("app.startup.retry"))!.focus();
    await ui.click(t("app.startup.retry"));
    expect(ui.host.querySelector("input")?.value).toBe("note.txt");
    expect(ui.body().value).toBe("requested");
    expect(document.activeElement).toBe(ui.body());
    expect(ui.host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    ui.close();
    ui.host.remove();
  }
});

it("초안을 읽지 못하면 새 편집으로 덮어쓰지 않고 재시도로 복구한다", async () => {
  const ui = editor();
  try {
    await writeFileDraft("a", { name: "note", text: "keep" });
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementationOnce(() => { throw new Error("read"); });
    await ui.open("a");
    expect(ui.button(t("project.fileNew"))?.disabled).toBe(true);
    await ui.click(t("app.startup.retry"));
    expect(ui.body().value).toBe("keep");
  } finally { ui.close(); }
});

it("키보드로 새 파일과 기존 파일을 편집하면 입력란과 해당 목록 단추 사이에서 초점이 이어진다", async () => {
  const ui = editor();
  document.body.appendChild(ui.host);
  const activate = async (label: string) => {
    ui.button(label)!.focus();
    await ui.click(label);
  };
  try {
    await ui.open("a");
    await activate(t("project.fileNew"));
    const name = ui.host.querySelector("input")!;
    expect(document.activeElement).toBe(name);
    ui.type("note.txt", name);
    await activate(t("project.fileSave"));
    expect(document.activeElement).toBe(ui.button("note.txt"));
    await activate("note.txt");
    expect(document.activeElement).toBe(ui.body());
    await activate(t("project.fileDiscard"));
    expect(document.activeElement).toBe(ui.button("note.txt"));
    await activate(t("project.fileNew"));
    await activate(t("project.fileDiscard"));
    expect(document.activeElement).toBe(ui.button(t("project.fileNew")));
  } finally {
    ui.close();
    ui.host.remove();
  }
});

it.each(["ko", "en"] as const)("%s 저장 진행과 성공은 같은 상태 영역에서 알리고 실패는 이름이 있는 경고로 알린다", async language => {
  const previous = useI18nStore.getState().language;
  const ui = editor();
  try {
    useI18nStore.setState({ language });
    await ui.open("a");
    await ui.click(t("project.fileNew"));
    ui.type("note.txt", ui.host.querySelector("input")!);
    const status = ui.host.querySelector('[role="status"]')!;
    act(() => ui.button(t("project.fileSave"))!.click());
    expect(status.textContent).toBe(language === "ko" ? "note.txt 파일을 저장하는 중…" : "Saving note.txt…");
    expect(status.getAttribute("aria-label")).toBe(language === "ko" ? "파일 상태" : "File status");
    await ui.settle();
    expect(ui.host.querySelector('[role="status"]')).toBe(status);
    expect(status.textContent).toBe(t("project.fileSaved", { name: "note.txt" }));
    await ui.click(t("project.fileNew"));
    ui.type("note.txt", ui.host.querySelector("input")!);
    await ui.click(t("project.fileSave"));
    const alert = ui.host.querySelector('[role="alert"]')!;
    expect(alert.getAttribute("aria-label")).toBe(language === "ko" ? "파일 오류" : "File error");
    expect(alert.textContent).toBe(t("project.fileExists"));
    expect(status.textContent).toBe("");
  } finally {
    ui.close();
    useI18nStore.setState({ language: previous });
  }
});

it.each(["저장", "버리기"])("자동 저장 실패 후 대화상자를 닫아도 최신 편집을 지키고 %s 후에만 전환한다", async action => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const projects = {
    id: "a", name: "Alpha", failed: () => false, subscribe: () => () => undefined,
    list: async () => [{ id: "b", name: "Beta", revision: "1", tabs: 1, bytes: 100, updated_ms: 0 }],
    open: vi.fn(),
  };
  const host = document.createElement("div");
  const root = createRoot(host);
  const mount = () => act(async () => root.render(
    <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
      <ProjectDialog />
    </ControllerContext.Provider>,
  ));
  async function waitForFile(selector: string) {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
      expect(host.querySelector(selector)).not.toBeNull();
    });
  }
  const click = (selector: string) => act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
  const switchProject = () => click('button[aria-label="' + t("project.restore") + ' Beta"]');
  const body = () => host.querySelector("textarea")!;
  function type(value: string) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(body(), value);
      body().dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  try {
    await saveFile("a", "note", "original");
    await saveFile("a", "other", "other");
    await mount();
    act(() => { host.querySelector("details")!.open = true; });
    await waitForFile("button[data-file]");
    await click('[data-file="note"]');
    await waitForFile("textarea");
    expect(body().value).toBe("original");
    type("first");
    expect(await readFileDraft("a")).toMatchObject({ text: "first" });
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => { throw Error("quota"); });
    expect(warnsOnUnload()).toBe(false);
    type("latest");
    await waitForFile('details [role="alert"]');
    expect(host.textContent).toContain(t("project.fileDraftFailed"));
    expect(await readFileDraft("a")).toMatchObject({ text: "first" });
    expect(warnsOnUnload()).toBe(true);
    expect(host.querySelector("[data-file]")).toBeNull();
    await switchProject();
    await click('[role="group"] button');
    await waitForFile("details[open] textarea");
    expect(body().value).toBe("latest");
    act(() => root.render(null));
    expect(warnsOnUnload()).toBe(true);
    await mount();
    await waitForFile("details[open] textarea");
    expect(body().value).toBe("latest");
    await switchProject();
    await click('[role="group"] button:nth-of-type(2)');
    expect(projects.open).not.toHaveBeenCalled();
    await waitForFile("details[open] textarea");
    expect(body().value).toBe("latest");
    expect(await readFile("a", "note")).toBe("original");
    expect(await readFileDraft("b")).toBeUndefined();
    await click(action === "저장" ? "details button:first-of-type" : "details button:last-of-type");
    await waitForFile('button[data-file="other"]:not([disabled])');
    expect(await readFile("a", "note")).toBe(action === "저장" ? "latest" : "original");
    expect(await readFileDraft("a")).toBeUndefined();
    expect(warnsOnUnload()).toBe(false);
    await click('[data-file="other"]');
    await waitForFile("textarea");
    expect(body().value).toBe("other");
    await switchProject();
    await click('[role="group"] button:nth-of-type(2)');
    expect(projects.open).toHaveBeenCalledTimes(1);
  } finally { act(() => root.unmount()); }
});
