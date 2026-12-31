import { afterEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import { packCatalog } from "../../i18n/catalog";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import type { SessionController } from "../terminal/sessionController";
import { createFleetTalkSession, FleetTalk } from "./FleetTalk";
import { click, flushAsync, renderUi, setValue } from "./testSupport";

/**
 * 받는 AI로 고를 수 없는 카드는 체크박스만 꺼져 있고 왜 그런지 말하지 않았다(읽기 전용만 "읽기 전용으로 보기" 단추로
 * 짐작할 수 있었다). 카드가 그 터미널 창과 같은 말로 이유를 적고, 꺼진 체크박스의 설명으로도 잇는다.
 */

const original = useWorkbenchStore.getState();
afterEach(() => useWorkbenchStore.setState({ panes: original.panes, modal: original.modal }));

const pane = (id: string, more: Partial<PaneMeta> = {}): PaneMeta => ({
  leafId: id, viewId: id, title: id, phase: "live", sessionId: id, workloadId: null,
  agent: { agent: "codex", pid: 1, detected_at_ms: 1 }, cwd: null, error: null, usage: null, flowBlocked: false,
  ...more,
});

function open(panes: Record<string, PaneMeta>) {
  useWorkbenchStore.setState({ panes, modal: { kind: "mission-list" } });
  const sendDraft = vi.fn<SessionController["sendDraft"]>(async () => {});
  const controller = {
    agentScreen: () => ({ seq: "1", text: "Ready" }), draftOutputSeq: () => "1", agentScreenUpdating: () => false,
    draftInputGuard: () => () => true, sendDraft,
  } as unknown as SessionController;
  const session = createFleetTalkSession();
  const members = (rows: Record<string, PaneMeta>) => Object.values(rows).map(row => ({ pane: row, label: row.title, open: vi.fn() }));
  const chat = (rows: Record<string, PaneMeta>) => <ControllerContext.Provider value={controller}>
    <FleetTalk session={session} prefix="test-" members={members(rows)} />
  </ControllerContext.Provider>;
  const ui = renderUi(chat(panes));
  /** 카드 하나가 보여 주는 것: 체크박스가 꺼졌는지, 적힌 이유, 체크박스의 설명으로 읽히는 글. */
  const card = (name: string) => {
    const article = [...ui.container.querySelectorAll("article")].find(item => item.querySelector("b")?.textContent === name)!;
    const box = article.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    return {
      disabled: box.disabled,
      reason: article.querySelector("[data-recipient-blocked]")?.textContent ?? null,
      described: (box.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean)
        .map(id => document.getElementById(id)?.textContent ?? `missing:${id}`),
    };
  };
  return { ...ui, chat, card, sendDraft };
}

it("고를 수 없는 카드는 그 터미널 창과 같은 말로 이유를 적고 체크박스의 설명으로 잇는다", () => {
  const ui = open({
    ok: pane("ok"),
    watch: pane("watch", { readOnly: true }),
    owned: pane("owned", { readOnly: true, ownerViewId: "view-9", ownerLabel: "MacBook" }),
    unnamed: pane("unnamed", { ownerViewId: "view-9" }),
    away: pane("away", { reconnecting: true }),
    restoring: pane("restoring", { phase: "replaying", recoveringTransport: true }),
    starting: pane("starting", { phase: "starting", sessionId: null }),
    ended: pane("ended", { phase: "exited" }),
    failed: pane("failed", { phase: "failed", reconnecting: true }),
    shell: pane("shell", { agent: null }),
    detached: pane("detached", { phase: "detached" }),
    lost: pane("lost", { phase: "detached", error: "status query failed" }),
  });
  try {
    const reasons: Record<string, string> = {
      watch: t("hosts.noOwner"),
      owned: t("hosts.owner", { name: "MacBook" }),
      unnamed: t("hosts.owner", { name: "view-9" }),
      away: t("terminal.overlay.reconnecting"),
      restoring: t("terminal.overlay.reconnecting"),
      starting: t("monitor.phase.starting"),
      ended: t("monitor.phase.exited"),
      failed: t("monitor.phase.failed"),
      shell: t("missions.talk.checkOutputOnly", { name: "shell" }),
      detached: t("monitor.phase.detached"),
      // 상태 조회만 실패한 창은 머리글처럼 연결 해제로 단정하지 않고 그 사유를 적는다.
      lost: "status query failed",
    };
    // 고를 수 있는 카드에는 이유도 설명도 없다.
    expect(ui.card("ok")).toEqual({ disabled: false, reason: null, described: [] });
    for (const [name, reason] of Object.entries(reasons)) {
      expect({ name, ...ui.card(name) }).toEqual({ name, disabled: true, reason, described: [reason] });
    }
    // 이유는 번역된 문장이다(키가 그대로 보이지 않는다) — 서로 다른 상태는 서로 다른 말로 읽힌다.
    for (const reason of Object.values(reasons)) expect(reason).toMatch(/^(?![a-z]+\.[a-zA-Z.]+$)\S/);
    expect(new Set(Object.values(reasons)).size).toBe(10);
    // 설명 id는 카드마다 다르다.
    const ids = [...ui.container.querySelectorAll("[data-recipient-blocked]")].map(item => item.id);
    expect(new Set(ids).size).toBe(11);
  } finally { ui.unmount(); }
});

it("다시 고를 수 있게 되면 이유를 지우고, 고를 수 없게 되면 그때 적는다", () => {
  const rows = { a: pane("a"), b: pane("b", { reconnecting: true }) };
  const ui = open(rows);
  try {
    expect([ui.card("a").reason, ui.card("b").reason]).toEqual([null, t("terminal.overlay.reconnecting")]);
    ui.rerender(ui.chat({ a: { ...rows.a, readOnly: true }, b: { ...rows.b, reconnecting: false } }));
    expect(ui.card("a")).toEqual({ disabled: true, reason: t("hosts.noOwner"), described: [t("hosts.noOwner")] });
    expect(ui.card("b")).toEqual({ disabled: false, reason: null, described: [] });
  } finally { ui.unmount(); }
});

it("보낸 뒤 고를 수 없게 된 카드는 이유와 마지막 전송 결과를 함께 설명으로 읽는다", async () => {
  const rows = { a: pane("a"), b: pane("b") };
  const ui = open(rows);
  try {
    click(ui.container.querySelector("article input[type=checkbox]"));
    setValue(ui.container.querySelector("textarea")!, "Review");
    click(ui.container.querySelector(".fleet-talk-send button"));
    await flushAsync();
    expect(ui.sendDraft).toHaveBeenCalledTimes(1);
    const sent = ui.container.querySelector("article [data-last-send]")!.textContent!;
    expect(ui.card("a")).toEqual({ disabled: false, reason: null, described: [sent] });
    ui.rerender(ui.chat({ a: { ...rows.a, readOnly: true }, b: rows.b }));
    expect(ui.card("a")).toEqual({ disabled: true, reason: t("hosts.noOwner"), described: [t("hosts.noOwner"), sent] });
  } finally { ui.unmount(); }
});

it("이유에 쓰는 문구는 프로덕션의 시작 사전에 두 언어 모두 들어 있다", () => {
  // 개발 서버와 vitest는 모든 문구를 함께 읽어 프로덕션 분할에서 빠진 키(원시 키 노출)를 놓친다.
  const startup = packCatalog("startup");
  const keys = ["hosts.noOwner", "hosts.owner", "terminal.overlay.reconnecting", "missions.talk.checkOutputOnly",
    ...["starting", "replaying", "failed", "exited", "detached"].map(phase => `monitor.phase.${phase}`)];
  for (const key of keys) {
    const at = startup.keys.indexOf(key);
    expect({ key, ko: !!startup.ko[at], en: !!startup.en[at] }).toEqual({ key, ko: true, en: true });
  }
});
