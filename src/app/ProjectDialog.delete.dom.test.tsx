import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { ControllerContext } from "./controllerContext";
import { ProjectDialog } from "./ProjectDialog";
import { t } from "../i18n";

it.each([false, true])("동명 프로젝트의 삭제 버튼과 확인창에서 대상을 구분한다 (저장본 정보 동일: %s)", async identical => {
  const rows = [2, identical ? 2 : 5].map((tabs, index) => ({
    id: `project-${index}`, name: "서버", revision: "1", tabs, bytes: tabs * 1024, updated_ms: tabs * 1000,
  }));
  const projects = {
    id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: async () => rows, remove: vi.fn(),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    const choices = host.querySelectorAll("li");
    expect(choices).toHaveLength(2);
    const descriptions = [...choices].map(row => row.querySelector("small")!.textContent);
    expect(descriptions[0]).not.toBe(descriptions[1]);
    for (const [index, row] of [...choices].entries()) {
      const details = row.querySelector("small")!;
      const button = row.querySelector<HTMLButtonElement>("button:last-child")!;
      button.focus();
      act(() => button.click());
      expect(host.querySelector("#project-confirm")?.textContent).toContain(details.textContent);
      expect(host.querySelector("#project-confirm")?.textContent).not.toContain(descriptions[1 - index]);
      expect(document.getElementById(button.getAttribute("aria-describedby")!)).toBe(details);
      const cancel = host.querySelector<HTMLButtonElement>('[role="group"] [aria-keyshortcuts="Escape"]')!;
      expect(document.activeElement).toBe(cancel);
      act(() => cancel.click());
      expect(document.activeElement).toBe(button);
    }
    expect(projects.remove).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("삭제 확인을 열거나 취소한 Enter를 계속 눌러도 방금 이동한 단추가 실행되지 않는다", async () => {
  const row = { id: "a", name: "Alpha", revision: "1", tabs: 1, bytes: 1024, updated_ms: 1000 };
  const projects = {
    id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: async () => [row], remove: vi.fn(),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const enter = (repeat: boolean) => act(() => {
    const button = document.activeElement as HTMLButtonElement;
    const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
    // 합성 키 이벤트에는 브라우저의 기본 버튼 활성화가 없다.
    if (button.dispatchEvent(event)) button.click();
  });
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    const opener = host.querySelector<HTMLButtonElement>("li button:last-child")!;
    opener.focus();
    enter(false);
    const cancel = host.querySelector('[role="group"] [aria-keyshortcuts="Escape"]')!;
    expect(document.activeElement).toBe(cancel);
    enter(true);
    expect(host.querySelector("#project-confirm")).not.toBeNull();
    expect(document.activeElement).toBe(cancel);
    enter(false);
    expect(document.activeElement).toBe(opener);
    enter(true);
    expect(host.querySelector("#project-confirm")).toBeNull();
    expect(projects.remove).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("삭제 결과를 모른 채 목록 갱신도 실패하면 두 안내를 유지하고 목록만 다시 조회한다", async () => {
  const row = { id: "A", name: "A", revision: "1", tabs: 1, bytes: 1024, updated_ms: 1000 };
  const projects = {
    id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn().mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]),
    remove: vi.fn().mockRejectedValue(new Error("timeout")),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const refresh = () => host.querySelector<HTMLButtonElement>('[aria-describedby="project-error"]')!.click();
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    act(() => host.querySelector<HTMLButtonElement>("li button:last-child")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[role="group"] button:nth-child(2)')!.click());
    await act(async () => refresh());
    const error = host.querySelector('[role="alert"]')!;
    expect(error.textContent).toContain(t("project.refreshFailed"));
    expect(error.textContent).toContain(t("project.deleteUnconfirmed"));
    await act(async () => refresh());
    expect(projects.remove).toHaveBeenCalledTimes(1);
    expect(host.querySelector("#project-error")).toBeNull();
    expect(host.querySelector("#project-confirm")).toBeNull();
    expect(host.querySelector("li strong")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["삭제", "전환"])("삭제 실패를 복구하고 재시도한 뒤 다음 %s 확인에는 이전 완료 안내를 남기지 않는다", async next => {
  const rows = ["A", "B"].map(id => ({ id, name: id, revision: "1", tabs: 1, bytes: 1024, updated_ms: 1000 }));
  const projects = {
    id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce(rows).mockResolvedValue([rows[1]]),
    remove: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const open = () => act(() => host.querySelector<HTMLButtonElement>("li button:last-child")!.click());
  const confirm = () => host.querySelector<HTMLButtonElement>('[role="group"] button:nth-child(2)')!.click();
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    open();
    await act(async () => confirm());
    expect(host.querySelector("#project-error")?.textContent).toBe(t("project.deleteUnconfirmed"));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-describedby="project-error"]')!.click());
    expect(host.querySelector("#project-error")).toBeNull();
    open();
    await act(async () => confirm());
    const status = host.querySelector("#project-save-status")!;
    expect(status.textContent).toBe(t("project.deleted"));
    if (next === "삭제") open();
    else act(() => host.querySelector<HTMLButtonElement>("li button:first-of-type")!.click());
    expect(host.querySelector("#project-confirm strong")?.textContent).toBe("B");
    expect(status.textContent).toBe("");
    act(() => host.querySelector<HTMLButtonElement>('[role="group"] [aria-keyshortcuts="Escape"]')!.click());
    expect(projects.remove).toHaveBeenCalledTimes(2);
    expect(host.querySelector("li strong")?.textContent).toBe("B");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["복구", "만료", "ID 충돌", "복구 후 목록 실패"])("삭제한 배치를 다시 연 프로젝트 창에서 처리한다 · %s", async outcome => {
  vi.useFakeTimers();
  const row = { id: "A", name: "Work", revision: "v1", tabs: 1, bytes: 512, updated_ms: 1000 };
  const saved = { ...row, expires_ms: Date.now() + 600_000 };
  let deleted = false;
  let restored = false;
  let pendingList: Promise<void> | undefined;
  let collision = false;
  let listFailure = outcome === "복구 후 목록 실패";
  const projects = {
    id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: async (receive: (rows: typeof saved[]) => void) => {
      if (restored && pendingList) await pendingList;
      if (restored && listFailure) {
        listFailure = false;
        throw Error("offline");
      }
      receive(deleted ? [saved] : []);
      return deleted ? collision ? [{ ...row, name: "Other", revision: "v2" }] : [] : [row];
    },
    remove: vi.fn(async () => { deleted = true; }),
    undoDelete: vi.fn(async () => { deleted = false; restored = true; }),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (key: string) => act(async () => root.render(
    <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
      <ProjectDialog key={key} />
    </ControllerContext.Provider>,
  ));
  const undo = () => [...host.querySelectorAll("button")].find(b => b.textContent === t("project.undoDelete"));
  const refresh = () => host.querySelector<HTMLButtonElement>('[aria-describedby="project-error"]')!.click();
  try {
    await render("first");
    act(() => host.querySelector<HTMLButtonElement>("li button:last-child")!.click());
    expect(host.querySelector("#project-confirm")?.textContent).toContain(t("project.deleteHelp"));
    await act(async () => host.querySelector<HTMLButtonElement>('[role="group"] button:nth-child(2)')!.click());
    expect(projects.remove).toHaveBeenCalledWith(row);
    expect(undo()).toBeDefined();
    collision = outcome === "ID 충돌";
    await render("reopen");
    expect(host.querySelector("#undo-v1")?.textContent).toContain(row.name);
    if (outcome === "만료") {
      undo()!.focus();
      act(() => { vi.advanceTimersByTime(600_000); });
      expect(undo()).toBeUndefined();
      expect(projects.undoDelete).not.toHaveBeenCalled();
      expect([...host.querySelectorAll('[role="status"]')].map(el => el.textContent))
        .toContain(t("project.undoExpired", { name: row.name }));
      expect(document.activeElement).toBe(host.querySelector("#project-name"));
      return;
    }
    if (outcome === "ID 충돌") {
      expect(undo()!.disabled).toBe(true);
      expect(host.querySelector("#undo-v1")?.textContent).toContain(t("project.undoIdConflict"));
      expect(undo()!.getAttribute("aria-describedby")).toContain("undo-v1");
      undo()!.click();
      expect(projects.undoDelete).not.toHaveBeenCalled();
      collision = false;
      await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === t("project.refresh"))!.click());
      expect(undo()!.disabled).toBe(false);
      await act(async () => undo()!.click());
      expect(projects.undoDelete).toHaveBeenCalledTimes(1);
      expect(host.querySelector("li strong")?.textContent).toBe(row.name);
      return;
    }
    projects.undoDelete.mockRejectedValueOnce(Error("offline"));
    undo()!.focus();
    await act(async () => undo()!.click());
    expect(document.activeElement).toBe(host.querySelector("#project-name"));
    expect(undo()!.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(t("project.recoverUnconfirmed"));
    await act(async () => refresh());
    let finish!: () => void;
    pendingList = new Promise<void>(resolve => { finish = resolve; });
    undo()!.focus();
    await act(async () => { undo()!.click(); undo()!.click(); });
    expect(projects.undoDelete).toHaveBeenCalledWith(saved);
    expect(undo()).toBeUndefined();
    expect(document.activeElement).toBe(host.querySelector("#project-name"));
    const close = host.querySelector<HTMLButtonElement>("header button")!;
    if (listFailure) close.focus();
    await act(async () => finish());
    expect(document.activeElement).toBe(outcome === "복구 후 목록 실패" ? close : host.querySelector("#project-name"));
    if (outcome === "복구 후 목록 실패") {
      expect(host.querySelector("#project-error")?.textContent).toBe(t("project.recoveredListFailed"));
      await act(async () => refresh());
    } else {
      expect(host.querySelector("#project-save-status")?.textContent).toBe(t("project.recovered"));
    }
    expect(host.querySelector("li strong")?.textContent).toBe(row.name);
    expect(projects.undoDelete).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
