/**
 * 접수된 '지금 보내기'가 실행되기 전에 대상 터미널이 끝난 경우를 찾는다 — 그것을 스스로 알리지 않는 이전 데몬에서 쓴다.
 *
 * 지금의 데몬은 그런 예약을 `not_run` 영수증과 그 터미널의 기록(`target_done` · `fire-…`)으로 남긴다
 * (`automation/not_run.rs`). 그 기록이 곧 알림이 되고(`automationStore.ts` `claimNoticeKey`), 여기서는 아래 조건
 * (영수증이 `unconfirmed`가 아니다 · 그 터미널의 기록이 있다)에 걸려 겹쳐 알리지 않는다.
 *
 * 이전 데몬은 끝난 터미널에 보내지 않고 그 예약을 닫는다(`automation/mod.rs` `sync_targets`). 이 닫힘에는 실패 이벤트가 없다.
 * - 고른 터미널 규칙: 대상이 `session-exited`로 닫히고 영수증이 `unconfirmed`가 된다. `target_done`은 조용한 변화다.
 * - 모든 터미널 규칙: 대상이 상태도 이벤트도 없이 목록에서 빠진다.
 * 그래서 "지금 전송합니다 — 실패하면 그 이유를 보입니다"라고 안내받은 사람에게 그 뒤로 아무것도 보이지 않았다.
 *
 * `unconfirmed`와 '목록에서 빠짐'은 실행하지 않았다는 뜻이 아니다. 쓰다가 결과를 모르게 된 전송도 `unconfirmed`이고,
 * 모든 터미널 규칙은 조건을 잠깐 벗어난 살아 있는 터미널도 목록에서 뺀다(예약째 30초 맡아 두었다가 돌아오면 보낸다).
 * 그래서 미실행은 아래가 모두 맞을 때만 알린다.
 * - 같은 요청이 접수 상태(pending)인 것을 직전 목록에서 보았다.
 * - 모든 터미널 규칙이면 그 터미널이 끝난 것을 이 창이 보았다.
 * - 그 직전 목록 뒤로 그 터미널의 기록이 없다. 데몬은 터미널에 닿았을 수 있는 전송마다 영수증을 확정하는 그
 *   잠금에서 그 터미널의 기록(fired·failed·초안의 paused)을 남긴다. 기록이 있으면 그 기록의 알림이 결과를 말한다.
 * - 그 사이의 기록을 빠짐없이 받았다(목록의 기록은 한 프레임에 맞춰 잘린다).
 *
 * shortcut: 이전 데몬에서는 살아 있는 채 목록에서 빠진 뒤(데몬이 예약째 맡아 둔 동안) 끝난 터미널과 종료 이벤트보다 목록을
 * 먼저 읽은 경우를 알리지 못한다, `not_run`을 남기는 데몬만 받게 되면 이 파일을 지운다.
 */
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";

/** 이 창이 만드는 이유 코드 — 데몬 기록에는 없다. */
export const FIRE_ENDED_UNSENT = "fire-session-exited";

/** 한 번의 `automation.list` 응답. 데몬이 규칙과 기록을 한 잠금에서 읽었다 — 따로 읽은 둘을 짝지으면 결과 기록을 놓친다. */
export interface ListedAutomation {
  rules: readonly AutomationRule[];
  /** 새것이 앞이다. 앞선 응답에도 있던 항목은 같은 객체다(`reuseHistory`). */
  history: readonly AutomationChangedPayload[];
  historyTotal?: number;
}

/** 직전 목록에서 접수 상태였던 예약. */
interface Reserved {
  ruleId: string;
  sessionId: string;
  requestId: string;
  /** 그 목록의 가장 새 기록 — 그 앞에 쌓인 것만 이 예약의 결과일 수 있다. */
  newest: AutomationChangedPayload | undefined;
}

/** 직전 목록 뒤로 그 터미널의 기록이 생겼는가. 그 사이의 기록을 다 받지 못했으면 생긴 것으로 본다. */
function recordedSince(listed: ListedAutomation, fire: Reserved): boolean {
  const { history } = listed;
  const at = fire.newest ? history.indexOf(fire.newest) : history.length === listed.historyTotal ? history.length : -1;
  // 고른 터미널 규칙의 닫힘 기록(target_done·session-exited)은 전송의 결과가 아니다.
  return at < 0 || history.slice(0, at).some(entry => entry.rule_id === fire.ruleId && entry.session_id === fire.sessionId &&
    !(entry.change === "target_done" && entry.reason_code === "session-exited"));
}

/**
 * 목록 응답을 차례로 받아, 실행 전 종료로 닫힌 예약마다 실패 알림 하나를 돌려주는 함수를 만든다.
 * `ended`는 이 창이 `session.exited`를 받은 터미널이다.
 */
export function unsentFireWatch() {
  let reserved: Reserved[] = [];
  return (listed: ListedAutomation, ended: ReadonlySet<string>, now: number): AutomationChangedPayload[] => {
    const found: AutomationChangedPayload[] = [];
    for (const fire of reserved) {
      const rule = listed.rules.find(item => item.rule_id === fire.ruleId);
      if (!rule) continue;
      const target = rule.targets.find(item => item.session_id === fire.sessionId);
      const receipt = target?.manual_fire;
      const closed = target
        ? target.reason_code === "session-exited" && receipt?.request_id === fire.requestId && receipt.status === "unconfirmed"
        : rule.spec.target.kind === "all" && ended.has(fire.sessionId);
      if (!closed || recordedSince(listed, fire)) continue;
      found.push({
        rule_id: fire.ruleId, session_id: fire.sessionId, change: "failed", reason_code: FIRE_ENDED_UNSENT,
        name: rule.spec.name === "" ? null : rule.spec.name, text: null, at_ms: now,
        // 같은 요청·터미널은 다시 읽어도 한 번만 쌓인다.
        event_id: `${FIRE_ENDED_UNSENT}:${fire.requestId}:${fire.sessionId}`,
      });
    }
    reserved = [];
    for (const rule of listed.rules) {
      for (const target of rule.targets) {
        const receipt = target.manual_fire;
        if (receipt?.status !== "pending") continue;
        reserved.push({ ruleId: rule.rule_id, sessionId: target.session_id, requestId: receipt.request_id, newest: listed.history[0] });
      }
    }
    return found;
  };
}
