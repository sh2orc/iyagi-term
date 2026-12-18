import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t, translate } from "../i18n";
import type { SessionController } from "../features/terminal/sessionController";
import { ControllerContext } from "./controllerContext";
import { ProjectDialog } from "./ProjectDialog";

it("프로젝트 목록 조회 실패 후 새로고침하면 진행과 빈 목록 결과를 공지한다", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const projects = {
    id: "default", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn().mockRejectedValueOnce(Error("offline")).mockReturnValueOnce(pending.then(() => [])),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    expect(host.querySelector('#project-error[role="alert"]')?.textContent).toBe(t("project.listFailed"));
    const refresh = host.querySelector<HTMLButtonElement>('button[aria-describedby="project-error"]')!;
    expect(refresh.textContent).toBe(t("project.refresh"));
    await act(async () => refresh.click());
    expect(host.querySelector("#project-error")).toBeNull();
    expect(host.querySelector('#project-save-status[role="status"]')?.textContent).toBe(t("project.loading"));
    const regions = [...host.querySelectorAll('[role="status"]')];
    await act(async () => finish());
    expect(host.querySelector("li")?.textContent).toBe(t("project.empty"));
    expect(regions.some(node => node.isConnected && node.textContent === t("project.resultCount", { count: 0 }))).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["ko", "en"] as const)("저장본이 없는 프로젝트 목록은 현재 배치를 저장할 버튼 이름을 안내한다 (%s)", language => {
  expect(translate(language, "project.empty")).toContain(translate(language, "project.save"));
});

it.each(["일치 항목", "빈 목록에서 지우기 버튼", "빈 목록에서 직접 삭제"])("전환과 목록 갱신이 실패해도 기존 목록의 검색 결과를 안내하고 재조회 시 검색어를 유지한다 (%s)", async result => {
  const empty = result !== "일치 항목";
  const row = { id: "2", name: "Beta", revision: "1", tabs: 1, bytes: 1024, updated_ms: 0 };
  const projects = {
    id: "1", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn().mockResolvedValueOnce([row]).mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(empty ? [] : [row, { ...row, id: "3", name: "Gamma" }]),
    open: vi.fn().mockRejectedValueOnce(new Error("revision changed")),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const refresh = () => host.querySelector<HTMLButtonElement>('button[aria-describedby="project-error"]')!;
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    act(() => host.querySelector<HTMLButtonElement>("li button")!.click());
    await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="group"] button')[1].click());
    await act(async () => refresh().click());
    act(() => host.querySelector<HTMLButtonElement>('[role="group"] button')!.click());
    const search = host.querySelector<HTMLInputElement>("#project-search")!;
    const typeSearch = (value: string) => act(() => {
      search.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    typeSearch("gam");
    const alert = host.querySelector('#project-error[role="alert"]')!;
    expect(alert.textContent).toMatch(/이전 목록|previous list/i);
    expect(alert.textContent).toContain(t("project.refresh"));
    expect(host.querySelector("li")).toBeNull();
    expect(host.querySelector('[aria-atomic="true"]')?.textContent).toBe(t("project.noMatches"));
    // 재조회가 실패해도 필터 해제로 다시 보이는 행 수와 오류를 함께 안내한다.
    act(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(search.value).toBe("");
    expect(host.querySelector("li strong")?.textContent).toBe("Beta");
    expect(host.querySelector("#project-error")?.textContent).toBe(t("project.refreshFailed"));
    expect(host.querySelector('[aria-atomic="true"]')?.textContent).toBe(t("project.resultCount", { count: 1 }));
    typeSearch("gam");
    refresh().focus();
    await act(async () => refresh().click());
    expect(search.value).toBe("gam");
    expect(document.activeElement).toBe(search);
    expect(host.querySelector<HTMLInputElement>("#project-name")!.value).toBe("Default");
    expect(host.querySelector("#project-error")).toBeNull();
    if (empty) {
      expect(host.querySelector('[aria-atomic="true"]')?.textContent).toBe(t("project.noMatches"));
      expect(host.querySelector("li")).toBeNull();
      if (result === "빈 목록에서 직접 삭제") typeSearch("");
      else act(() => host.querySelector<HTMLButtonElement>('button[aria-keyshortcuts="Escape"]')!.click());
      expect(host.querySelector("li")?.textContent).toBe(t("project.empty"));
      expect(host.querySelector("#project-search")).toBeNull();
      expect(document.activeElement?.id).toBe("project-name");
    } else {
      expect(host.querySelector("li strong")?.textContent).toBe("Gamma");
      act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
      expect(document.activeElement).toBe(host.querySelector("li button"));
    }
    expect(projects.open).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it("전환 실패를 취소한 뒤 다른 프로젝트를 선택하면 이전 전환 오류가 따라오지 않는다", async () => {
  const rows = ["Alpha", "Beta", "Gamma"].map(name => ({
    id: name, name, revision: "1", tabs: 1, bytes: 1024, updated_ms: 0,
  }));
  const projects = {
    id: "Alpha", name: "Alpha", failed: () => false, subscribe: () => () => undefined,
    list: async () => rows, open: vi.fn().mockRejectedValueOnce(new Error("revision changed")),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    const [current, beta, gamma] = host.querySelectorAll<HTMLButtonElement>("li button:first-of-type");
    act(() => beta.click());
    await act(async () => host.querySelectorAll<HTMLButtonElement>('[role="group"] button')[1].click());
    expect(host.querySelector("#project-error")?.textContent).toBe(t("project.openFailed"));
    act(() => host.querySelector<HTMLButtonElement>('[role="group"] button')!.click());
    expect(document.activeElement).toBe(beta);
    act(() => gamma.click());
    expect(host.querySelector("#project-confirm strong")?.textContent).toBe("Gamma");
    expect(host.querySelector("#project-error")).toBeNull();
    expect(host.querySelector('li[aria-current="true"]')).toBe(current.closest("li"));
    expect(projects.open).toHaveBeenCalledTimes(1);
    expect(projects.open).toHaveBeenCalledWith(expect.anything(), rows[1]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each(["NFC", "NFD"] as const)("동명 프로젝트의 복원 버튼과 전환 확인창에서 대상을 구분하고 실패 후 초점을 복원한다 (%s)", async form => {
  const rows = [1, 2, 5].map(id => ({
    id: String(id), name: id === 1 ? "Default" : "서버".normalize(id === 5 ? form : "NFC"), revision: "1",
    tabs: 2, bytes: 2048, updated_ms: 2000,
  }));
  const projects = {
    id: "1", name: "Default", failed: () => false, subscribe: () => () => undefined,
    list: vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce([...rows].reverse()),
    open: vi.fn().mockRejectedValueOnce(new Error("revision changed")),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{ projects } as unknown as SessionController}>
        <ProjectDialog />
      </ControllerContext.Provider>,
    ));
    const [current, first, second] = host.querySelectorAll<HTMLButtonElement>("li button:first-of-type");
    expect(current.getAttribute("aria-describedby")).toBe("project-current");
    for (const [index, button] of [first, second].entries()) {
      const row = rows[index + 1];
      expect(button.closest("li")!.querySelector("strong")!.textContent).toBe(row.name);
      const description = document.getElementById(button.getAttribute("aria-describedby")!);
      expect(description).toBe(button.closest("li")!.querySelector("small"));
      expect(description?.textContent).toContain(`ID ${row.id}`);
    }
    second.focus();
    act(() => second.click());
    const actions = host.querySelector('[role="group"]')!;
    expect(actions.querySelector("#project-confirm")?.textContent).toContain(`ID ${rows[2].id}`);
    const restore = actions.querySelectorAll("button")[1];
    act(() => restore.click());
    expect(restore.disabled).toBe(true);
    await act(async () => {});
    expect(projects.open).toHaveBeenCalledWith(expect.anything(), rows[2]);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => actions.querySelector<HTMLButtonElement>('[aria-describedby="project-error"]')!.click());
    expect(document.activeElement).toBe(second);
    expect(host.querySelector('li[aria-current="true"]')).toBe(current.closest("li"));
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
