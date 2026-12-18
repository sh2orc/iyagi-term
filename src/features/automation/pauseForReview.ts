import { RpcClientError, type AutomationRuleSnapshot, type DaemonClient } from "../daemon/client";
import { useAutomationStore } from "./automationStore";

/** 데몬이 "다른 곳에서 실행이 바뀌었다"고 거절했는가 — 요청이 옛 실행 버전일 때. */
function executionChanged(error: unknown): boolean {
  return error instanceof RpcClientError && error.details?.reason_code === "automation_execution_changed";
}

/**
 * 누른 뒤 다른 창의 멈춤·재개·편집은 없었는가. 데몬은 규칙이 보내거나 실패할 때마다 실행 버전만 바꾸고
 * 갱신 시각은 상태·설정이 바뀔 때만 고친다 — automationStore.ts의 untouchedSince과 같은 판정이다.
 */
function untouchedSince(viewed: AutomationRuleSnapshot, latest: AutomationRuleSnapshot): boolean {
  return latest.status === "active" && latest.updated_at_ms === viewed.updated_at_ms
    && latest.rule_revision === viewed.rule_revision;
}

/** 다시 읽은 목록에서 그 규칙. 읽지 못하면 undefined — 옛 버전으로 되풀이하지 않게. */
async function latestRule(client: Pick<DaemonClient, "automationList">, ruleId: string): Promise<AutomationRuleSnapshot | undefined> {
  try {
    return (await client.automationList()).rules.find(rule => rule.rule_id === ruleId);
  } catch {
    return undefined;
  }
}

/**
 * 공유 클라이언트의 "자동 입력 끄기 · 초안만 받기"에 안전한 재시도를 건다. 다른 터미널이 보내거나
 * 실패하는 동안 누르면 데몬은 옛 실행 버전으로 거절하고 쓰고 있는 입력은 그대로 전송된다. 멈춤
 * (pauseRules)과 같이 다시 읽은 버전으로 한 번만 다시 보내되, 다른 창의 재개·멈춤·편집·종료가
 * 먼저였으면 그 요청을 덮지 않도록 거절을 그대로 돌려준다. 실행 버전을 실지 않은 요청(pane의
 * "초안만 받기")과 다른 동작은 손대지 않고 보낸다.
 */
export function retryPauseForReviewOnce(client: Pick<DaemonClient, "automationUpdate" | "automationList">): void {
  const send = client.automationUpdate.bind(client);
  client.automationUpdate = async (params) => {
    if (params.action !== "pause_for_review" || params.expected_execution_revision == null) return send(params);
    // 화면보다 먼저 갱신된 규칙은 사용자가 본 시점의 변경 여부를 판정할 기준이 될 수 없다.
    const viewed = useAutomationStore.getState().rules.find(rule =>
      rule.rule_id === params.rule_id && "execution_revision" in rule &&
      rule.execution_revision === params.expected_execution_revision);
    try {
      return await send(params);
    } catch (error) {
      const latest = viewed && executionChanged(error) ? await latestRule(client, params.rule_id) : undefined;
      if (!viewed || !latest?.execution_revision || !untouchedSince(viewed, latest)) throw error;
      return send({ ...params, expected_execution_revision: latest.execution_revision });
    }
  };
}
