/**
 * 타이틀 앞 활동 마커의 판정: 에이전트 자체 보고(Claude 레지스트리 status)가
 * 있으면 그것을, 없으면 출력 활동을 근거로 한다.
 */

import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { agentActivityFromStatus, agentActivityLabel, agentDisplayName, agentTitleLabel, isAgentBusy, isKnownAgent, paneAgentLabel, paneStatusLabel, resolveAgentActivity } from "./agentNames";

describe("agentActivityFromStatus", () => {
  it("Claude 레지스트리 status 넷을 세 상태로 접는다", () => {
    expect(agentActivityFromStatus("busy")).toBe("working");
    expect(agentActivityFromStatus("shell")).toBe("working");
    expect(agentActivityFromStatus("waiting")).toBe("waiting");
    expect(agentActivityFromStatus("idle")).toBe("idle");
  });

  it("모르는 값·없음은 null — 추측하지 않는다", () => {
    expect(agentActivityFromStatus(null)).toBeNull();
    expect(agentActivityFromStatus(undefined)).toBeNull();
    expect(agentActivityFromStatus("")).toBeNull();
    expect(agentActivityFromStatus("BUSY")).toBeNull();
  });
});

describe("resolveAgentActivity", () => {
  it("자체 보고가 있으면 출력 활동과 무관하게 그것을 믿는다", () => {
    expect(resolveAgentActivity({ session_status: "idle" }, true)).toBe("idle");
    expect(resolveAgentActivity({ session_status: "busy" }, false)).toBe("working");
    expect(resolveAgentActivity({ session_status: "waiting" }, true)).toBe("waiting");
  });

  it("자체 보고가 없으면(Codex·opencode) 출력 활동으로 대신한다", () => {
    expect(resolveAgentActivity({ session_status: null }, true)).toBe("working");
    expect(resolveAgentActivity({ session_status: null }, false)).toBe("idle");
    expect(resolveAgentActivity({ session_status: undefined }, true)).toBe("working");
  });
});

describe("agentActivityLabel / isAgentBusy", () => {
  it("idle은 마커가 없으므로 문구도 없다", () => {
    expect(agentActivityLabel("idle", "claude")).toBeNull();
  });

  it("작업 중·확인 대기 문구에 에이전트 표시 이름을 넣는다", () => {
    expect(agentActivityLabel("working", "claude")).toBe(
      t("terminal.agent.working", { name: t("terminal.agent.claude") }),
    );
    expect(agentActivityLabel("waiting", "codex")).toBe(
      t("terminal.agent.waiting", { name: t("terminal.agent.codex") }),
    );
    expect(agentActivityLabel("working", "gemini")).toBe(t("terminal.agent.working", { name: "Gemini CLI" }));
    // 모르는 에이전트 id는 그대로 이름으로 쓴다(깨지지 않게).
    expect(agentActivityLabel("working", "other-cli")).toBe(t("terminal.agent.working", { name: "other-cli" }));
  });

  it("isAgentBusy는 busy·shell만 참이다", () => {
    expect(isAgentBusy({ session_status: "busy" })).toBe(true);
    expect(isAgentBusy({ session_status: "shell" })).toBe(true);
    expect(isAgentBusy({ session_status: "waiting" })).toBe(false);
    expect(isAgentBusy({ session_status: null })).toBe(false);
  });
});

describe("Kimi CLI provider 표시", () => {
  it("Kimi provider와 다른 provider를 구분하고 CLI 자체를 인식한다", () => {
    expect(isKnownAgent("kimi")).toBe(true);
    expect(agentDisplayName("kimi", "K3", "Kimi Code")).toBe("Kimi Code");
    expect(agentDisplayName("kimi", "gpt-4.1", "openai")).toBe("Kimi CLI · openai");
    expect(agentDisplayName("kimi", "kimi-k3.1-pro", "Kimi Open Platform")).toBe("Kimi CLI · Kimi Open Platform");
    expect(agentDisplayName("kimi", null, null)).toBe("Kimi CLI");
  });
});

describe("agentTitleLabel — 창 제목의 provider·모델 표시", () => {
  it("Kimi는 provider 이름과 모델·effort를 함께 붙인다", () => {
    expect(agentTitleLabel({ agent: "kimi", provider: "Kimi Code", model: "K3.1 Pro", effort: "high" })).toBe(
      "Kimi Code · K3.1 Pro · high",
    );
    expect(agentTitleLabel({ agent: "kimi", provider: null, model: null, effort: null })).toBe("Kimi CLI");
  });

  it("다른 에이전트도 이름·모델이 같이 읽힌다(GLM Claude는 Z.ai)", () => {
    expect(agentTitleLabel({ agent: "claude", model: "glm-5.3", effort: null, provider: null })).toBe(
      "Z.ai · glm-5.3",
    );
    expect(agentTitleLabel({ agent: "codex", model: "gpt-5.6-sol", effort: "high", provider: null })).toBe(
      "Codex · gpt-5.6-sol · high",
    );
  });
});

describe("paneAgentLabel / paneStatusLabel — 상태줄에서 읽은 mcode 표시", () => {
  it("상태줄이 no model을 보고하면 데몬에 남은 이전 모델과 effort를 다시 표시하지 않는다", () => {
    const agent = { agent: "mcode", model: "M4", effort: "max", provider: null } as const;
    const empty = { agent, mcodeStatus: { model: null, effort: null } };
    expect(paneAgentLabel(empty)).toBe("MiniMax Code");
    expect(paneStatusLabel(empty)).toBeNull();
    const effortOnly = { agent, mcodeStatus: { model: null, effort: "high" } };
    expect(paneAgentLabel(effortOnly)).toBe("MiniMax Code · high");
    expect(paneStatusLabel(effortOnly)).toBe("MiniMax Code · high");
  });

  it("감지되지 않은 mcode도 상태줄에서 읽은 모델·effort로 표시한다", () => {
    const pane = { agent: null, mcodeStatus: { model: "M4", effort: "max" } };
    expect(paneAgentLabel(pane)).toBe("MiniMax Code · M4 · max");
    expect(paneStatusLabel(pane)).toBe("MiniMax Code · M4 · max");
  });

  it("mcode는 데몬이 아는 값보다 화면에 보이는 값을 먼저 쓴다", () => {
    const agent = { agent: "mcode", model: null, effort: null, provider: null } as const;
    expect(paneAgentLabel({ agent, mcodeStatus: { model: "M4", effort: "max" } })).toBe("MiniMax Code · M4 · max");
    expect(paneAgentLabel({ agent, mcodeStatus: null })).toBe("MiniMax Code");
    // 상태줄이 minimal로 줄었으면 effort는 비어 있다 — 추측하지 않는다.
    expect(paneAgentLabel({ agent: null, mcodeStatus: { model: "M4", effort: null } })).toBe("MiniMax Code · M4");
  });

  it("상태줄에 값이 없으면(좁은 pane) 데몬이 mcode 기록에서 읽은 값으로 대신한다", () => {
    const agent = { agent: "mcode", model: "M4", effort: "max", provider: null } as const;
    expect(paneAgentLabel({ agent, mcodeStatus: null })).toBe("MiniMax Code · M4 · max");
    expect(paneStatusLabel({ agent, mcodeStatus: null })).toBe("MiniMax Code · M4 · max");
    // 화면에 보이는 값이 정본이다 — 데몬 값과 다르면 화면 값을 쓴다.
    expect(paneAgentLabel({ agent, mcodeStatus: { model: "M4", effort: "high" } })).toBe("MiniMax Code · M4 · high");
    expect(paneStatusLabel({ agent, mcodeStatus: { model: "M4", effort: "high" } })).toBe("MiniMax Code · M4 · high");
    // 데몬이 effort만 알아도 붙인다.
    expect(paneStatusLabel({ agent: { agent: "mcode", model: null, effort: "max", provider: null }, mcodeStatus: null }))
      .toBe("MiniMax Code · max");
  });

  it("다른 에이전트는 데몬이 알려 준 값 그대로이고 상태줄 표시는 붙지 않는다", () => {
    const agent = { agent: "codex", model: "gpt-5.6-sol", effort: "high", provider: null } as const;
    expect(paneAgentLabel({ agent, mcodeStatus: { model: "M4", effort: "max" } })).toBe("Codex · gpt-5.6-sol · high");
    expect(paneStatusLabel({ agent, mcodeStatus: { model: "M4", effort: "max" } })).toBeNull();
  });

  it("근거가 없으면 아무것도 붙이지 않는다", () => {
    expect(paneAgentLabel({ agent: null, mcodeStatus: null })).toBeNull();
    expect(paneStatusLabel({ agent: null, mcodeStatus: null })).toBeNull();
    // 상태줄에 모델이 없을 때(`✦ no model`)도 붙일 값이 없다.
    expect(paneAgentLabel({ agent: null, mcodeStatus: { model: null, effort: null } })).toBeNull();
    expect(paneStatusLabel({ agent: null, mcodeStatus: { model: null, effort: null } })).toBeNull();
    expect(paneStatusLabel({ agent: { agent: "claude", model: "claude-opus-5", effort: null, provider: null }, mcodeStatus: null })).toBeNull();
  });
});
