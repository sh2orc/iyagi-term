import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEventHandler } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { deliveryLabelKey, roleLabel } from "./labels";
import { MessageRecovery, UnsentReplacementDraft } from "./MessageRecovery";
import { canReplaceInstruction, previousInstructionRun } from "./messageSubmission";
import { selectDecisionByAnswerMessage, selectMissionMessages } from "./selectors";
import { instructionReceipt } from "./fleetInbox";
import { useMissionStore } from "./store";
import { formatClock, useArtifactText } from "./viewUtils";

// Index metadata only. A long conversation should not load every message body
// or restore a journal entry for each recipient just to show the issue count.
export function useTeamDelivery(mission: Mission, notes: readonly Message[], runId?: string | null) {
  const decisions = useMissionStore(state => state.decisions);
  const index = useMemo(() => {
    const latest = new Map<string | null, Message>();
    const queued = new Map<string | null, number>();
    const replacements = new Map<string, Message>();
    const failed: Message[] = [];
    const instructions = notes.filter(message => message.role === "user" && message.mission_id === mission.id &&
      !selectDecisionByAnswerMessage({ decisions }, mission.id, message.id));
    for (const message of instructions) {
      if (message.supersedes_message_id) replacements.set(message.supersedes_message_id, message);
    }
    for (const message of instructions) {
      if (replacements.has(message.id)) continue;
      const target = message.target_task_id;
      // Keep the receipt and its history on the same run. Between attempts
      // only unassigned instructions belong to the upcoming run.
      if (!target || !message.run_id || message.run_id === runId) {
        latest.set(target, message);
        if (message.delivery === "queued") queued.set(target, (queued.get(target) ?? 0) + 1);
      }
      if (message.delivery === "unknown" || message.delivery === "rejected") failed.push(message);
    }
    return { latest, queued, replacements, failed };
  }, [notes, decisions, mission.id, runId]);
  const issues = useMissionStore(useShallow(state => index.failed.filter(message => {
    const task = message.target_task_id ? state.tasks[message.target_task_id] : null;
    return canReplaceInstruction(mission, message, task ?? null);
  })));
  return { issues, latest: index.latest, queued: index.queued, replacements: index.replacements };
}

type ReceiptProps = {
  last: Message;
  revealId?: string;
  runId?: string | null;
  queued: number;
  recipient: string;
  showOutput: boolean;
  disabled: boolean;
  issues: readonly Message[];
  replacements: ReadonlyMap<string, Message>;
  review: (messageId: string, origin: HTMLButtonElement) => void;
  keepVisible?: (runId: string) => () => void;
  className?: string;
  id?: string;
};

// Mount the history only on demand. Live receipt updates must not change the
// message being read, the active conversation, or the draft's delivery target.
export function InstructionReceipt(props: ReceiptProps) {
  const { last, queued, recipient, className, id, disabled } = props;
  const { t } = useI18n();
  const toggle = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const panelId = useId();
  const [selection, select] = useState<string | null>(null);
  const selected = props.revealId ?? selection;
  useLayoutEffect(() => {
    if (props.revealId && !disabled) select(props.revealId);
  }, [props.revealId, disabled]);
  const reading = !!selected && !disabled;
  const { runId, keepVisible } = props;
  useLayoutEffect(() => {
    if (reading && runId) return keepVisible?.(runId);
  }, [reading, runId, keepVisible]);
  useLayoutEffect(() => {
    if (selected) panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  useLayoutEffect(() => {
    if (disabled && selected) select(null);
    const previous = focused.current;
    if (previous && (!previous.isConnected || previous.matches(":disabled"))) {
      focused.current = null;
      if (document.activeElement === document.body || document.activeElement === previous) panel.current?.focus({ preventScroll: true });
    }
  });
  const summary = instructionReceipt(t, last, queued);
  const close = () => {
    select(null);
    toggle.current?.focus({ preventScroll: true });
  };
  return <div className="instruction-receipt" onKeyDown={event => {
    if (!selected || event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) close();
  }}>
    <button type="button" ref={toggle} className="link receipt-toggle" disabled={disabled}
      aria-expanded={reading} aria-controls={reading ? panelId : undefined}
      aria-label={[t("missions.talk.sentInstructions"), recipient, summary].join(" · ")}
      onClick={() => selected ? close() : select(last.id)}>
      <span id={id} className={className} role="status" data-delivery={last.delivery}>{summary}</span>
      <span aria-hidden="true">{selected ? " ▴" : " ▾"}</span>
    </button>
    {selected && !disabled && <div id={panelId} className="receipt-history" role="region" ref={panel} tabIndex={-1}
      onFocusCapture={event => { focused.current = event.target; }}
      onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}
      aria-label={t("missions.talk.sentInstructions") + " · " + recipient}>
      <InstructionHistory {...props} selected={selected} select={select} onReview={messageId => {
        if (!toggle.current) return;
        select(null);
        props.review(messageId, toggle.current);
      }} />
    </div>}
  </div>;
}

function InstructionHistory({ last, runId, replacements, issues, selected, select, onReview, showOutput }: ReceiptProps & {
  selected: string; select: (id: string) => void; onReview: (id: string) => void;
}) {
  const { t } = useI18n();
  const messages = useMissionStore(s => selectMissionMessages(s, last.mission_id));
  const decisions = useMissionStore(s => s.decisions);
  const history = useMemo(() => messages.filter(message => message.role === "user" &&
    message.target_task_id === last.target_task_id &&
    (!message.target_task_id || !message.run_id || message.run_id === runId) &&
    !replacements.has(message.id) && !selectDecisionByAnswerMessage({ decisions }, last.mission_id, message.id)),
  [messages, decisions, last.target_task_id, last.mission_id, runId, replacements]);
  const index = history.findIndex(message => message.id === selected);
  const current = history[index];
  // Cycle through only the outstanding instructions, including ones older than a delivered one.
  const nextQueued = history.find((m, i) => i > index && m.delivery === "queued") ??
    history.find((m, i) => i < index && m.delivery === "queued");
  return <>
    <div className="receipt-nav">
      {current && history.length > 1 && <>
        <button type="button" aria-label={t("missions.talk.olderInstruction")} disabled={!index}
          onClick={() => select(history[index - 1].id)}>‹</button>
        <span>{index + 1}/{history.length}</span>
        <button type="button" aria-label={t("missions.talk.newerInstruction")} disabled={index === history.length - 1}
          onClick={() => select(history[index + 1].id)}>›</button>
      </>}
      {nextQueued && <button type="button" className="link receipt-queued" onClick={() => select(nextQueued.id)}>
        {t("missions.talk.nextQueued")}
      </button>}
      {selected !== last.id && <button type="button" className="link receipt-latest" onClick={() => select(last.id)}>
        {t("missions.talk.latestInstruction")}
      </button>}
    </div>
    {current ? <>
      <small role="status" data-delivery={current.delivery}>{formatClock(current.created_at)} · {
        t(current.delivery === "queued" ? current.run_id ? "missions.talk.waitingAcceptance" : "missions.talk.waitingAssignment"
          : deliveryLabelKey(current.delivery))}</small>
      <InstructionText key={JSON.stringify([current.id, showOutput])} message={current} showOutput={showOutput} />
      {issues.some(issue => issue.id === current.id) && <button type="button" className="receipt-review"
        onClick={() => onReview(current.id)}>{t("missions.talk.reviewInstruction")}</button>}
    </> : <small role="status">{t(replacements.has(selected) ? "missions.talk.replaced" : "missions.messageRecovery.changed")}</small>}
  </>;
}

function InstructionText({ message, showOutput }: { message: Message; showOutput: boolean }) {
  const { t } = useI18n();
  const [reveal, setReveal] = useState(showOutput);
  const [retry, setRetry] = useState(0);
  const body = useArtifactText(reveal ? message.body_ref : null, retry);
  if (!reveal) return <button type="button" className="link receipt-reveal"
    onClick={event => {
      event.currentTarget.parentElement?.focus({ preventScroll: true });
      setReveal(true);
    }}>{t("missions.messageRecovery.original")}</button>;
  if (body.error && !body.expired) return <button type="button" onClick={event => {
    event.currentTarget.parentElement?.focus({ preventScroll: true });
    setRetry(n => n + 1);
  }}>
    {t("missions.lead.bodyError")} {t("missions.result.refresh")}</button>;
  return <p dir="auto" className="receipt-text" tabIndex={0}>{body.expired ? t("missions.error.code.contentExpired")
    : body.text ?? t("missions.list.loading")}</p>;
}

// 여러 번 다시 보냈더라도 마지막 후속 지시의 상태만 안내한다. 원문은 선택할 때까지 읽지 않는다.
function latestFollowUp(original: Message | undefined, replacements: ReadonlyMap<string, Message>) {
  if (!original) return;
  let item = original;
  const seen = new Set<string>();
  while (replacements.has(item.id)) {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    const next = replacements.get(item.id)!;
    if (next.mission_id !== original.mission_id || next.target_task_id !== original.target_task_id) return;
    item = next;
  }
  return item === original ? undefined : item;
}

export function TeamDeliveryReview({ mission, names, issues, replacements, id, select, focusTask, sendGuard, sendBlocked, comparingTaskId, onKeyDown, teamQueue }: {
  mission: Mission; names: ReadonlyMap<string, string>; issues: readonly Message[];
  replacements: ReadonlyMap<string, Message>; id: string; select: (id: string) => void;
  focusTask?: (id: string, anchor: string) => void;
  sendGuard?: () => boolean;
  sendBlocked?: boolean;
  comparingTaskId?: string;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
  teamQueue?: { draftIds: ReadonlySet<string> };
}) {
  const { t } = useI18n();
  const [retry, setRetry] = useState(0);
  const current = issues.find(message => message.id === id);
  const original = useMissionStore(state => state.messages[id]);
  const replacement = original?.mission_id === mission.id ? latestFollowUp(original, replacements) : undefined;
  const followUpIssue = replacement && issues.find(message => message.id === replacement.id);
  const next = followUpIssue ?? issues[0];
  const tasks = useMissionStore(state => state.tasks);
  const taskId = current?.target_task_id;
  const body = useArtifactText(current?.body_ref ?? null, retry);
  const panel = useRef<HTMLElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const previous = focused.current;
    if (previous && !previous.isConnected) {
      focused.current = null;
      if (document.activeElement === document.body) panel.current?.focus({ preventScroll: true });
    }
  });
  const recipient = (message: Message) => message.target_task_id
    ? names.get(message.target_task_id) ?? t("missions.pending.missingTask") : roleLabel(t, "lead");
  const label = (message: Message) => {
    const previous = previousInstructionRun(message, message.target_task_id ? tasks[message.target_task_id] : undefined);
    return [recipient(message), previous && t("missions.talk.previousRun"), formatClock(message.created_at),
      t(deliveryLabelKey(message.delivery)), teamQueue?.draftIds.has(message.id) && t("missions.talk.draft")].filter(Boolean).join(" · ");
  };
  return <section className="team-delivery-review" aria-label={t("missions.talk.reviewTitle")} ref={panel} tabIndex={-1}
    onFocusCapture={event => { focused.current = event.target; }}
    onBlurCapture={event => { if (event.relatedTarget) focused.current = null; }}
    onKeyDown={onKeyDown}>
    {issues.length > 1 && <label>{teamQueue
      ? t("missions.team.deliveryIssues", { count: issues.length })
      : t("missions.talk.reviewTitle")}{" "}
      <select disabled={sendBlocked} value={current?.id ?? ""} onChange={event => select(event.target.value)}>
        {!current && <option value="" disabled>{t("missions.talk.chooseIssue")}</option>}
        {issues.map((message, index) => <option key={message.id} value={message.id}>
          {index + 1}. {label(message)}
        </option>)}
      </select>
    </label>}
    {current ? <>
      {issues.length === 1 && <strong>{label(current)}</strong>}
      {taskId && names.has(taskId) && focusTask && <button type="button" className="link"
        data-chat-locate={"review-" + id} onClick={() => focusTask(taskId, "review-" + id)}>
        {t("missions.talk.locate", { name: recipient(current) })} ↗
      </button>}
      {body.error && !body.expired ? <button type="button" disabled={sendBlocked} onClick={() => setRetry(n => n + 1)}>
        {t("missions.lead.bodyError")} {t("missions.result.refresh")}</button>
        : <p className="team-original" dir="auto" tabIndex={0}>{body.expired ? t("missions.error.code.contentExpired")
          : body.text ?? t("missions.list.loading")}</p>}
      <MessageRecovery key={current.id} mission={mission} message={current} text={body.text}
        comparing={!!taskId && taskId === comparingTaskId}
        recipientLabel={recipient(current)} bodyError={body.error} sendGuard={sendGuard} sendBlocked={sendBlocked} />
    </> : <>
      <span role="status">{replacement
        ? t("missions.talk.followUp", { info: label(replacement) })
        : original?.mission_id === mission.id && original.delivery === "delivered" ? label(original)
        : t("missions.messageRecovery.changed")}
        {teamQueue && !next && !sendBlocked && <span className="muted"> · {t("missions.team.noMoreIssues")}</span>}
      </span>
      {replacement && original && <UnsentReplacementDraft message={original} replacement={replacements.get(original.id)} />}
      {next && <button type="button" className="link review-next" disabled={sendBlocked} key={next.id}
        onClick={() => { panel.current?.focus({ preventScroll: true }); select(next.id); }}>
        {t(followUpIssue ? "missions.talk.reviewFollowUp" : "missions.talk.reviewNext")} · <bdi>{teamQueue ? label(next) : recipient(next)}</bdi> →
      </button>}
    </>}
  </section>;
}
