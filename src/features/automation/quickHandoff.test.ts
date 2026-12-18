/**
 * 자동 입력 규칙의 한도 전환 예약(armHandoffs): 데몬이 예약을 거절한 터미널은 남은 예약과
 * 함께 "확인이 필요한 터미널"로 알린다. 알려진 거절은 할 일이 적힌 기존 문구로, 그 밖의
 * 실패는 지금까지대로 터미널 이름과 원문으로 보인다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcClientError, type HandoffRule } from "../daemon/client";
import { t, translate, useI18nStore } from "../../i18n";
import { useHandoffRules } from "../terminal/autoHandoff";
import type { HandoffCandidate, HandoffSource } from "../terminal/handoff";
import { formatLaunchError } from "../workloads/managedRunErrors";
import { armHandoffs, type HandoffController } from "./quickHandoff";

const RULE = "rule-1";
const labelFor = (id: string): string => `term-${id}`;

const source = (sessionId: string): HandoffSource =>
  ({ leafId: `leaf-${sessionId}`, sessionId, agent: "kimi", pid: 7, conversation: null, cwd: "/work" }) as HandoffSource;
const target = { kind: "claude", provider: "claude", selection: { model: "", effort: "" }, quota: "available" } as unknown as HandoffCandidate;

type Reserve = (sessionId: string, requestId: string) => Promise<HandoffRule[]>;

/** 예약 두 개(sess-a·sess-b)를 든 계획과 가짜 컨트롤러. 거절 뒤에는 목록(list)을 다시 읽는다. */
function setup(reserve: Reserve = async () => [], list: HandoffRule[] | (() => HandoffRule[]) = []) {
  const controller = {
    reserveHandoff: vi.fn(async (s: HandoffSource, _choice: HandoffCandidate, requestId: string,
      _resumeOnExit: boolean, _ruleId?: string) => reserve(s.sessionId, requestId)),
    handoffRules: vi.fn(async (): Promise<HandoffRule[]> => (typeof list === "function" ? list() : list)),
  };
  const plan = [source("sess-a"), source("sess-b")].map(s => ({ source: s, target }));
  const arm = () => armHandoffs(controller as unknown as HandoffController, plan, RULE, labelFor);
  const message = async (): Promise<string> => arm().catch((error: Error) => error.message);
  return { controller, arm, message };
}

const refusing = (sessionId: string, error: Error): Reserve => async (id) => {
  if (id === sessionId) throw error;
  return [];
};

afterEach(() => {
  useHandoffRules.setState({ rules: {} });
  useI18nStore.getState().setLanguage(null);
});

describe("armHandoffs", () => {
  it("모든 예약이 끝나면 예약한 터미널 수를 알린다", async () => {
    const { controller, arm } = setup();
    await expect(arm()).resolves.toBe(t("automation.handoff.scheduled", { count: 2 }));
    // 예약마다 다른 요청 id로, 같은 규칙에 묶어 보낸다.
    const ids = controller.reserveHandoff.mock.calls.map(call => call[2]);
    expect(new Set(ids).size).toBe(2);
    for (const call of controller.reserveHandoff.mock.calls) expect(call[4]).toBe(RULE);
    // 거절이 없으면 목록을 다시 읽지 않는다.
    expect(controller.handoffRules).not.toHaveBeenCalled();
  });

  it.each([
    ["source already has a handoff", "automation.handoff.conflict"],
    ["AI automation rule is no longer active", "automation.handoff.needsActive"],
    ["AI automation target changed", "automation.error.rejected.automation_target_missing"],
  ])("데몬 거절 %s은 할 일이 적힌 문구로 알린다", async (daemon, key) => {
    const { message } = setup(refusing("sess-a", new RpcClientError("INVALID_STATE", daemon, false)));
    const text = await message();
    // 충돌 문구는 터미널 이름을 스스로 담고, 규칙 쪽 사정의 문구는 어느 터미널이 빠졌는지 이름을 앞에 둔다.
    const expected = key === "automation.handoff.conflict" ? t(key, { terminal: "term-sess-a" }) : `term-sess-a · ${t(key)}`;
    expect(text).toBe(t("automation.handoff.partial", { count: 1, errors: expected }));
    // 예전 문구의 흔적 — 일어나지 않은 "실행 등록"과 데몬의 영어 문장 — 이 남지 않는다.
    expect(text).not.toMatch(/INVALID_STATE|실행 등록|source already|no longer active|target changed/);
  });

  it("같은 규칙 쪽 거절이 여러 터미널에 나도 줄마다 그 터미널을 짚는다", async () => {
    const { message } = setup(async () => {
      throw new RpcClientError("INVALID_STATE", "AI automation rule is no longer active", false);
    });
    expect(await message()).toBe(t("automation.handoff.partial", {
      count: 0,
      errors: ["term-sess-a", "term-sess-b"].map(terminal => `${terminal} · ${t("automation.handoff.needsActive")}`).join("\n"),
    }));
  });

  it("거절 문구는 화면 언어를 따른다", async () => {
    useI18nStore.getState().setLanguage("en");
    const { message } = setup(refusing("sess-b", new RpcClientError("INVALID_STATE", "AI automation rule is no longer active", false)));
    expect(await message()).toBe(t("automation.handoff.partial", {
      count: 1,
      errors: `term-sess-b · ${translate("en", "automation.handoff.needsActive")}`,
    }));
  });

  it("데몬 문장 앞뒤의 공백은 같은 거절로 본다", async () => {
    const { message } = setup(refusing("sess-a", new RpcClientError("INVALID_STATE", "  source already has a handoff\n", false)));
    expect(await message()).toBe(t("automation.handoff.partial", {
      count: 1,
      errors: t("automation.handoff.conflict", { terminal: "term-sess-a" }),
    }));
  });

  it("알려진 문장이라도 다른 오류 코드나 일반 Error면 원문 그대로 둔다", async () => {
    const otherCode = new RpcClientError("INTERNAL", "source already has a handoff", false);
    expect(await setup(refusing("sess-a", otherCode)).message()).toBe(t("automation.handoff.partial", {
      count: 1,
      errors: `term-sess-a · ${formatLaunchError(otherCode)}`,
    }));
    const plain = new Error("handoff route changed");
    expect(await setup(refusing("sess-b", plain)).message()).toBe(t("automation.handoff.partial", {
      count: 1,
      errors: `term-sess-b · ${formatLaunchError(plain)}`,
    }));
  });

  it("모르는 거절은 터미널 이름과 데몬 원문을 그대로 싣는다", async () => {
    const unknown = new RpcClientError("INVALID_STATE", "handoff reservation storage unavailable", false);
    const raw = await setup(refusing("sess-a", unknown)).message();
    expect(raw).toBe(t("automation.handoff.partial", { count: 1, errors: `term-sess-a · ${formatLaunchError(unknown)}` }));
    expect(raw).toContain("handoff reservation storage unavailable");
  });

  it("여러 터미널이 거절되면 건넨 수와 거절 문구를 줄로 나눠 담는다", async () => {
    const { message } = setup(async (id) => {
      throw new RpcClientError("INVALID_STATE", id === "sess-a" ? "source already has a handoff" : "unmapped refusal", false);
    });
    expect(await message()).toBe(t("automation.handoff.partial", {
      count: 0,
      errors: `${t("automation.handoff.conflict", { terminal: "term-sess-a" })}\nterm-sess-b · ${formatLaunchError(new RpcClientError("INVALID_STATE", "unmapped refusal", false))}`,
    }));
  });

  it("응답을 잃었지만 예약이 접수됐으면 실패로 세지 않는다", async () => {
    const committed: HandoffRule[] = [];
    const { arm, controller } = setup(async (id, requestId) => {
      if (id === "sess-a") {
        committed.push({ automation_rule_id: RULE, source_id: "sess-a", request_id: requestId, provider: "claude", status: "armed" });
        throw new Error("reply lost");
      }
      return [];
    }, () => committed);
    await expect(arm()).resolves.toBe(t("automation.handoff.scheduled", { count: 2 }));
    expect(controller.handoffRules).toHaveBeenCalledTimes(1);
  });

  it("거절 뒤의 목록 읽기가 실패해도 그 거절은 놓치지 않는다", async () => {
    const { message, controller } = setup(refusing("sess-a", new RpcClientError("INVALID_STATE", "AI automation target changed", false)));
    controller.handoffRules.mockRejectedValue(new Error("offline"));
    expect(await message()).toBe(t("automation.handoff.partial", {
      count: 1,
      errors: `term-sess-a · ${t("automation.error.rejected.automation_target_missing")}`,
    }));
  });
});
