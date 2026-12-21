import { beforeEach, expect, it, vi } from "vitest";
import FleetSpaces from "./FleetSpaces";
import { fakeMission, renderUi, resetAllMissionState } from "./testSupport";

beforeEach(resetAllMissionState);

// 브라우저는 aria-description이 없으면 title을 접근 가능한 설명으로 읽는다(HTML-AAM).
const description = (button: HTMLElement) => button.getAttribute("aria-description") ?? button.getAttribute("title") ?? "";

it("제목이 겹치지 않는 방은 방향키로 옮길 때마다 전체 ID를 읽히지 않고, 겹치는 방만 경로와 ID로 구별한다", () => {
  const unique = fakeMission({ id: "unique-mission-0001", title: "인증 정책" });
  const first = fakeMission({ id: "deploy-mission-0002", title: "배포 준비" });
  const second = fakeMission({ id: "deploy-mission-0003", title: "배포 준비" });
  const ui = renderUi(<FleetSpaces missions={[unique, first, second]} groupNames={new Map()} cliByBinding={null} onOpen={vi.fn()} />);
  const room = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-space-id="${id}"]`)!;
  try {
    expect(description(room(unique.id))).not.toContain(unique.id);
    // 마우스 툴팁은 경로를 그대로 보인다.
    expect(room(unique.id).title).toContain(unique.repository_path);
    for (const { id } of [first, second]) {
      expect(description(room(id))).toContain(id);
      expect(room(id).title).toContain(id);
    }
  } finally { ui.unmount(); }
});
