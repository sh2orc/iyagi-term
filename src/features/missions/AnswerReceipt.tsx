import type { Decision } from "../../generated/Decision";
import type { Message } from "../../generated/Message";
import { useI18n } from "../../i18n";
import { deliveryLabelKey, runModelText } from "./labels";
import { answerRecipientRun } from "./selectors";
import { useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";

// A queued reply may still be reassigned. Only show a model once the daemon
// has attached a recipient run, and keep that run even after later retries.
export function AnswerReceipt({ message, decision, fromBoard }: { message: Message; decision: Decision; fromBoard?: boolean }) {
  const { t } = useI18n();
  const run = useMissionStore(s => answerRecipientRun(s, message, decision));
  const status = message.delivery === "queued" && !message.run_id
    ? t("missions.talk.answerQueued") : t(deliveryLabelKey(message.delivery));
  const attempt = run && t("missions.team.attempt", { n: run.attempt });
  const model = run && runModelText(run);
  return <span className="mission-answer-receipt">
    <span className={`mission-msg-delivery delivery-${message.delivery}`}>{status}</span>
    {model && <> · <bdi>{model}</bdi></>}
    {run && <> · {fromBoard ? <button type="button" className="link"
      aria-label={[attempt, model, t("missions.detail.tab.activity")].filter(Boolean).join(" · ")}
      onClick={() => {
        if (answerRecipientRun(useMissionStore.getState(), message, decision)?.id !== run.id) return;
        useMissionUiStore.getState().selectTask(run.mission_id, run.task_id, { from: "board", runId: run.id });
      }}>{attempt} ↗</button> : attempt}</>}
  </span>;
}
