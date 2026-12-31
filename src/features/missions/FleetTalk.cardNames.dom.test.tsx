import { afterEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { createFleetTalkSession, FleetTalk } from "./FleetTalk";
import { renderUi } from "./testSupport";

const original = useWorkbenchStore.getState();
afterEach(() => useWorkbenchStore.setState({ panes: original.panes, modal: original.modal }));

/** 화면 낭독기가 버튼 목록에서 읽는 이름: aria-label이 있으면 그것, 없으면 보이는 글자다. */
const spoken = (button: Element) => button.getAttribute("aria-label") ?? button.textContent ?? "";

it("카드의 터미널 열기와 출력 인용 버튼은 어느 터미널의 것인지 이름으로 구별된다", () => {
  const pane = (id: string, more: Partial<PaneMeta> = {}): PaneMeta => ({
    leafId: id, viewId: id, title: id, phase: "live", sessionId: id, workloadId: null,
    agent: { agent: "codex", pid: 1, detected_at_ms: 1 }, cwd: null, error: null, usage: null, flowBlocked: false,
    ...more,
  });
  const panes = { build: pane("build"), deploy: pane("deploy"), logs: pane("logs", { readOnly: true }) };
  useWorkbenchStore.setState({ panes, modal: { kind: "mission-list" } });
  const controller = {
    agentScreen: () => ({ seq: "1", text: "Ready" }), draftOutputSeq: () => "1", agentScreenUpdating: () => false,
    draftInputGuard: () => () => true, sendDraft: async () => {},
  } as unknown as SessionController;
  const members = Object.values(panes).map(pane => ({ pane, label: pane.title, open: vi.fn() }));
  const ui = renderUi(<ControllerContext.Provider value={controller}>
    <FleetTalk session={createFleetTalkSession()} prefix="test-" members={members} />
  </ControllerContext.Provider>);

  const cards = [...ui.container.querySelectorAll("article")];
  expect(cards.map(card => card.querySelector("b")?.textContent)).toEqual(["build", "deploy", "logs"]);
  const names = cards.map(card => [...card.querySelectorAll("footer button")].map(spoken));
  expect(names).toEqual([
    [t("missions.agents.open") + " · build", t("missions.talk.freezeFor", { name: "build" }), t("missions.talk.quote") + " · build"],
    [t("missions.agents.open") + " · deploy", t("missions.talk.freezeFor", { name: "deploy" }), t("missions.talk.quote") + " · deploy"],
    [t("missions.agents.observe") + " · logs", t("missions.talk.freezeFor", { name: "logs" }), t("missions.talk.quote") + " · logs"],
  ]);
  // 버튼 목록으로 훑을 때 같은 이름이 두 번 나오지 않는다.
  expect(new Set(names.flat()).size).toBe(9);
  // 보이는 글자는 그대로이고, 이름은 그 글자로 시작한다(음성 명령은 보이는 글자로 부른다).
  const [open, , quote] = cards[0].querySelectorAll("footer button");
  expect([open.textContent, quote.textContent]).toEqual([t("missions.agents.open") + " ↗", t("missions.talk.quote")]);
  // 이름을 붙여도 인용 범위 설명은 남는다.
  expect(quote.getAttribute("aria-description")).toBeTruthy();
  expect(quote.getAttribute("aria-description")).toBe(quote.getAttribute("title"));
  ui.unmount();
});
