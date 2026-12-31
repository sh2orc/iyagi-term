import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionController } from "../features/terminal/sessionController";
import { makeLeaf } from "../features/terminal/splitTree";
import { t } from "../i18n";
import { useWorkbenchStore as store, type PaneMeta } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { TerminalOverview } from "./TerminalOverview";

const initial = store.getState();
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

// 창 하나가 탭 하나다. 제목이 곧 카드의 이름이다.
function show(panes: Record<string, Partial<PaneMeta>>) {
  const ids = Object.keys(panes);
  store.setState({
    tabs: ids.map(id => ({ kind: "terminal" as const, id: "tab-" + id, title: "Tab", root: makeLeaf(id, "view-" + id) })),
    panes: Object.fromEntries(ids.map(id => [id, {
      leafId: id, viewId: "view-" + id, title: id, phase: "live", sessionId: "session-" + id, workloadId: null,
      cwd: null, error: null, usage: null, flowBlocked: false, ...panes[id],
    } satisfies PaneMeta])),
    activeTabId: "tab-" + ids[0], focusedLeafId: ids[0], page: "terminal",
  });
  act(() => root.render(<ControllerContext.Provider value={{} as SessionController}>
    <TerminalOverview />
  </ControllerContext.Provider>));
}

function card(title: string) {
  const found = [...host.querySelectorAll("article")].find(item => item.querySelector("h3")!.textContent === title)!;
  const state = found.querySelector("[data-phase]")!;
  const button = found.querySelector("button")!;
  return {
    phase: state.getAttribute("data-phase"), state: state.textContent,
    described: document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(initial);
  vi.unstubAllGlobals();
});

it("연결을 다시 잇는 터미널과 연결 확인에 실패한 터미널을 화면 복원·실행 중·연결 해제와 구분해 적는다", () => {
  const reconnecting = t("terminal.overlay.reconnecting");
  const unchecked = t("terminal.session.statusCheckFailed");
  show({
    run: {},
    replay: { phase: "replaying" },
    // 로컬 데몬과의 연결이 끊겨 다시 잇는 중(창 머리글과 안내는 "다시 연결 중…")
    recover: { phase: "replaying", recoveringTransport: true },
    // 상태 조회만 실패했다 — 입력은 계속 전달된다(창 머리글은 "연결 상태 확인 실패")
    unsure: { phase: "detached", error: unchecked },
    // 원격 호스트 재연결: 첫 시도 중에는 단계가 실행 중으로 남고, 조용한 실패 뒤에는 화면 복원 중이 된다
    "host-wait": { hostId: "remote", readOnly: true, reconnecting: true },
    "host-retry": { hostId: "remote", phase: "replaying", readOnly: true, reconnecting: true },
    // 실패로 확정되면 실패가 먼저다
    "host-down": { hostId: "remote", phase: "failed", error: "boom", readOnly: true, reconnecting: true },
  });
  const seen = Object.fromEntries(["run", "replay", "recover", "unsure", "host-wait", "host-retry", "host-down"]
    .map(title => [title, card(title)]));
  expect(seen).toEqual({
    run: { phase: "live", state: t("monitor.phase.live"), described: t("monitor.phase.live") },
    replay: { phase: "replaying", state: t("monitor.phase.replaying"), described: t("monitor.phase.replaying") },
    recover: { phase: "replaying", state: reconnecting, described: reconnecting },
    unsure: { phase: "detached", state: unchecked, described: unchecked },
    "host-wait": { phase: "live", state: reconnecting, described: reconnecting },
    "host-retry": { phase: "replaying", state: reconnecting, described: reconnecting },
    "host-down": { phase: "failed", state: t("monitor.phase.failed"), described: t("monitor.phase.failed") },
  });
});

it("단계가 그대로여도 연결 복구가 시작되고 끝나면 카드의 상태를 바꾼다", () => {
  show({ build: { phase: "replaying" } });
  expect(card("build").state).toBe(t("monitor.phase.replaying"));
  act(() => store.getState().panePhase("build", "replaying", null, "recoveringTransport"));
  expect(card("build")).toMatchObject({ phase: "replaying", state: t("terminal.overlay.reconnecting") });
  act(() => store.getState().panePhase("build", "replaying"));
  expect(card("build").state).toBe(t("monitor.phase.replaying"));
});
