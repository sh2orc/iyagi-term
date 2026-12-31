import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import FleetSpaces from "./FleetSpaces";
import { fakeMission, renderUi, resetAllMissionState } from "./testSupport";
import { revealPressedTab } from "./useMapSelection";

const file = (name: string) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
// 관제 화면이 가져오는 스타일을 가져오는 순서대로 적용한다. 연결이 빠지거나 순서가 바뀌어도 드러난다.
const css = [...file("./MissionDashboard.tsx").matchAll(/^import "(\.\/[^"]+\.css)";$/gm)].map(([, name]) => file(name)).join("\n");
// happy-dom은 쉼표로 묶은 미디어 조건을 항상 거짓으로 본다. 지금 크기에 맞는 조건 하나만 남긴다.
const cssNow = () => css.replace(/@media ([^{]+?)\s*\{/g, (_, list: string) => {
  const queries = list.split(",").map(query => query.trim());
  return `@media ${queries.find(query => matchMedia(query).matches) ?? queries[0]} {`;
});
// happy-dom은 innerWidth 값만 바꾸면 미디어 조건을 다시 판정하지 않는다.
const { happyDOM } = window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } };
const viewport = (width: number, height: number) => happyDOM.setViewport({ width, height });
const { innerWidth, innerHeight } = window;

afterEach(() => {
  viewport(innerWidth, innerHeight);
  resetAllMissionState();
});

it.each([
  [320, 568, true], [390, 844, true], [620, 844, true], [844, 390, true],
  [621, 844, false], [844, 501, false], [961, 390, false], [1440, 900, false],
] as const)("%i×%i에서 도구 줄과 방 그림이 작업 상태를 아래로 밀지 않는다 (작은 화면 배치 %s)", (width, height, beside) => {
  resetAllMissionState();
  viewport(width, height);
  const missions = (["paused", "completed", "failed"] as const).map(state => fakeMission({ title: "작업 " + state, state }));
  const ui = renderUi(<FleetSpaces missions={missions} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()} />);
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = cssNow();
  try {
    expect(getComputedStyle(ui.container.querySelector(".fleet-space-tools")!).flexWrap).toBe(beside ? "nowrap" : "wrap");
    for (const mission of missions) {
      const room = ui.container.querySelector<HTMLElement>(`[data-space-id="${mission.id}"]`)!;
      const [picture, summary] = room.children;
      expect(picture.matches("svg.fleet-room")).toBe(true);
      expect(summary.querySelector(".fleet-room-status b")?.textContent).toBe(t(`missions.missionState.${mission.state}`));
      expect(getComputedStyle(room).display).toBe(beside ? "grid" : "flex");
      expect(getComputedStyle(summary).gridColumn).toBe(beside ? "2 / -1" : "");
    }
  } finally {
    ui.unmount();
    style.remove();
  }
});

it("탭 줄이 스스로 밀리지 않으면 도구 줄을 밀어 고른 탭을 보인다", () => {
  const tools = document.body.appendChild(document.createElement("div"));
  tools.className = "fleet-space-tools";
  tools.innerHTML = '<div><button aria-pressed="false"></button><button aria-pressed="true"></button></div>';
  const tabs = tools.querySelector("div")!, chosen = tabs.querySelector('[aria-pressed="true"]')!;
  const box = (el: Element, left: number, right: number) => vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(left, 0, right - left, 32));
  const size = (el: Element, scroll: number, client: number) => Object.defineProperties(el, { scrollWidth: { value: scroll }, clientWidth: { value: client } });
  size(tools, 900, 300); size(tabs, 700, 700);
  box(tools, 0, 300); box(tabs, 120, 820); box(chosen, 500, 640);
  revealPressedTab(tabs);
  expect([tools.scrollLeft, tabs.scrollLeft]).toEqual([340, 0]);
  tools.remove();
});
