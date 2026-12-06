import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutRoster } from "../features/terminal/layoutRoster";
import { t } from "../i18n";
import { LayoutRosterView } from "./LayoutEditorPage";

const roster: LayoutRoster = {
  unplaced: [{ sessionId: "s1", workloadId: "w1", title: "Build", cwd: "/work/payments/src/web", state: "RUNNING", agent: null }],
  placed: [{ leafId: "p1", tabId: "t1", tabTitle: "Release", title: "Shell", cwd: null, phase: "live", agent: null }],
};

describe("배치 편집 터미널 목록 검색", () => {
  let host: HTMLDivElement;
  let root: Root;
  const dragPlaced = vi.fn();
  const dragUnplaced = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root.render(<LayoutRosterView roster={roster} onPlacedPointerDown={dragPlaced} onUnplacedPointerDown={dragUnplaced} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  function filter(value: string) {
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("축약 전 경로와 그룹명을 검색하고 원래 세션이나 블록을 끌 수 있다", () => {
    filter(" PAYMENTS ");
    const session = host.querySelector('[data-layout-roster-session="s1"]')!;
    expect(host.querySelectorAll("li")).toHaveLength(1);
    session.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(dragUnplaced).toHaveBeenCalledWith(roster.unplaced[0], expect.anything());

    filter("release");
    const leaf = host.querySelector('[data-layout-roster-leaf="p1"]')!;
    expect(host.querySelectorAll("li")).toHaveLength(1);
    leaf.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(dragPlaced).toHaveBeenCalledWith("p1", expect.anything());
  });

  it("이름의 일부로 찾고, 결과가 없어도 같은 입력칸에서 전체 목록을 복원한다", () => {
    filter("uil");
    expect(host.querySelectorAll("li")).toHaveLength(1);
    expect(host.querySelector("li")?.textContent).toContain("Build");
    filter("missing");
    expect(host.querySelectorAll("section:not([hidden])")).toHaveLength(0);
    expect(host.querySelector('[role="status"]')?.textContent).toBe(t("layoutEditor.roster.noMatches"));
    filter("");
    expect(host.querySelectorAll("section:not([hidden])")).toHaveLength(2);
    expect(host.querySelectorAll("li")).toHaveLength(2);
    expect(host.querySelector('[role="status"]')).toBeNull();
  });
});
