import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AutomationFieldChoice as Choice } from "../../generated/AutomationFieldChoice";
import type { AutomationFieldReport as Report } from "../../generated/AutomationFieldReport";
import type { AutomationFieldAction } from "../../generated/AutomationFieldAction";
import { useI18n } from "../../i18n";
import { auditText } from "./auditMask";
import { reportError } from "./fieldReport";
import { handleReviewTextKey } from "./reviewTextKeys";
import { beginFieldMutation, refreshReviewIfCurrent } from "./automationStore";
import type { AutomationPageClient } from "./AutomationPage";

export type FieldEdit = { line: number; text: string };
// null은 제외한 줄이다. 이전 검증 결과나 승인 정보는 새 제안에 넘기지 않는다.
export type FieldSnapshot = { lines: (string | null)[]; submit: boolean };

export function PreviousFieldEdits({ edits, hint, hintId, firstEditRef }: {
  edits: FieldEdit[]; hint: string; hintId?: string; firstEditRef?: React.Ref<HTMLTextAreaElement>;
}) {
  const { t } = useI18n();
  return <fieldset>
    <legend>{t("automation.fields.previous")}</legend>
    <div id={hintId} role="status">{hint}</div>
    {edits.map((edit, index) => <label className="automation-field-edit" key={edit.line}>
      {t("automation.fields.previousLine", { n: edit.line })}
      <textarea ref={index === 0 ? firstEditRef : undefined} rows={2} readOnly value={edit.text} spellCheck={false} autoComplete="off" />
    </label>)}
  </fieldset>;
}

type Props = {
  sectionRef: (section: HTMLElement | null) => void;
  client: AutomationPageClient;
  rule: string;
  session: string;
  review: string;
  validationKey: string;
  context: string;
  text: string;
  submit: boolean;
  applied: boolean;
  applying?: boolean;
  awaitingReview: boolean;
  reviewTextId: string;
  disabled: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
  previousEdits?: FieldEdit[];
  initialDraft?: FieldSnapshot;
  previous?: FieldSnapshot;
  onModified: (modified: boolean, edits: FieldEdit[], previous?: FieldSnapshot) => void;
  onFocusIssue: (control: HTMLElement | null) => void;
  scrollControl: (control: HTMLElement, mode: "if-needed") => void;
  onMutation: (phase: "pending" | "failed") => void;
};

// 한 검토본에서만 보관한다. 서버에 적용한 뒤의 복원은 새 검토 ID로 undo를 요청한다.
type UndoStep =
  | { kind: "line"; index: number; before: Choice }
  | { kind: "submit"; before: boolean }
  | { kind: "cancel"; choices: Choice[]; submit: boolean };

const undoLimit = 32;
const masked = (choice: Choice) => choice.kind === "edit" && choice.text === "[redacted]";
// 길이 상한이 없어 긴 수정도 되돌릴 수 있다 — 가려진 줄만 이력에서 뺀다.
const omitFromHistory = (choice: Choice) => masked(choice);

// 가려진 줄의 과거 값과 전체 스냅샷만 폐기한다. 다른 줄과 Enter 변경은 독립적이다.
function withoutMaskedLines(steps: UndoStep[], choices: Choice[]) {
  return steps.filter(step => step.kind === "submit" || (step.kind === "line" && !masked(choices[step.index]!)));
}

// 거부한 줄을 빼고 나면 키 이름과 값이 서로 다른 입력 칸에 걸칠 수 있다.
// 검증 요청 전에 해당 수정값만 지우고 나머지 편집은 유지한다.
function maskSplitSecrets(lines: string[], choices: Choice[]): Choice[] {
  const selected = choices.flatMap((choice, i) => choice.kind === "reject" ? []
    : [{ i, text: choice.kind === "edit" ? choice.text : lines[i]! }]);
  if (auditText(selected.map(row => row.text).join("\n")) !== "[redacted]") return choices;

  const hidden = new Set<number>();
  for (const [index, row] of selected.entries()) {
    if (index === selected.length - 1 || auditText(row.text + "\n") !== "[redacted]") continue;
    hidden.add(row.i);
    const value = selected.slice(index + 1).find(next => next.text.trim());
    if (value) hidden.add(value.i);
  }
  return choices.map((choice, i) => choice.kind === "edit" && (!hidden.size || hidden.has(i))
    ? { kind: "edit", text: "[redacted]" } : choice);
}

type ReviewError =
  | { kind: "failure" | "policyChanged" | "mismatch" | "stale"; row?: number }
  | { kind: "editConflict"; rows: number[]; submit: boolean; duringPreview: boolean };

// The daemon joins only retained lines with a one-byte LF, even after an empty line.
// `row.bytes`는 JSON으로 인코딩한 크기라 줄마다 따옴표 2개가 붙는다 — 합친 글은 줄바꿈
// 하나가 2바이트가 되므로, 각 줄의 전송 크기의 합이 합친 글의 전송 크기와 정확히 같다.
function firstOverLimit(report: Report, choices: Choice[]) {
  let total = 0;
  for (const [i, choice] of choices.entries()) {
    if (choice.kind === "reject") continue;
    const row = report.rows[i];
    if (!row) return -1;
    total += row.bytes;
    if (total > report.limit) return i;
  }
  return -1;
}

function ProposalSelection({ lines, previous, disabled, onSelect }: {
  lines: string[];
  previous: (string | null)[];
  disabled: boolean;
  onSelect: (choices: Choice[]) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [selected, setSelected] = useState<number[]>([]);
  // 선택은 새 검토본의 줄 번호에만 유효하다. 사라진 줄은 서버에 보낼 선택 칸이 없다.
  if (previous.slice(lines.length).some(line => line !== null)) return <p>{t("automation.fields.shorter")}</p>;
  const merged = maskSplitSecrets(lines, lines.map((line, i): Choice => {
    const before = previous[i];
    if (selected.includes(i) || before === line) return { kind: "accept" };
    return before == null ? { kind: "reject" } : { kind: "edit", text: before };
  }));
  const sensitive = merged.some(masked);
  return <fieldset disabled={disabled}>
    <legend>{t("automation.fields.compareLines")}</legend>
    <div>{t("automation.fields.selectHint")}</div>
    {lines.map((line, i) => <div key={i}>
      <label>
        <input type="checkbox" checked={selected.includes(i)} aria-describedby={id + "-" + i}
          onChange={event => setSelected(event.target.checked ? [...selected, i] : selected.filter(n => n !== i))} />
        {t("automation.fields.selectLine", { n: i + 1 })}
      </label>
      <div id={id + "-" + i}>
        <del>{previous[i] == null ? t("automation.fields.removed") : auditText(previous[i]) || t("automation.fields.blank")}</del>
        {" → "}<ins>{auditText(line) || t("automation.fields.blank")}</ins>
      </div>
    </div>)}
    {sensitive && <div role="alert">{t("automation.fields.sensitive")}</div>}
    <button type="button" disabled={!selected.length || sensitive}
      onClick={() => onSelect(merged)}>{t("automation.fields.useSelected")}</button>
  </fieldset>;
}

// The parent remounts this editor when the proposal or its submission mode changes.
export function FieldReview(props: Props) {
  const { t } = useI18n();
  const id = useId();
  const appliedId = props.reviewTextId + "-applied";
  const split = useMemo(() => props.text.split("\n"), [props.text]);
  const lines = useMemo(() => split.length > 32 ? [props.text] : split, [split, props.text]);
  const [keepPrevious, setKeepPrevious] = useState(false);
  const firstPreviousEdit = useRef<HTMLTextAreaElement>(null);
  const previewSelection = useRef(false);
  const initial = () => lines.map((): Choice => ({ kind: "accept" }));
  const [choices, setChoices] = useState(() => props.initialDraft
    ? props.initialDraft.lines.map((text, i): Choice => text === null ? { kind: "reject" }
      : text === lines[i] ? { kind: "accept" } : { kind: "edit", text })
    : initial());
  const [submit, setSubmit] = useState(props.initialDraft?.submit ?? props.submit);
  const [history, setHistory] = useState<UndoStep[]>([]);
  const canceled = history.at(-1)?.kind === "cancel";
  const lastLineStep = new Map<number, number>();
  history.forEach((step, position) => {
    if (!canceled && step.kind === "line") lastLineStep.set(step.index, position);
  });
  const typing = useRef<{ index: number; history: UndoStep[] } | null>(null);
  const undoFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!undoFocus.current) return;
    document.getElementById(undoFocus.current)?.focus();
    undoFocus.current = null;
  }, [history]);
  // 원안의 Enter 설정과 편집 중인 설정이 다르면 원안의 안내를 읽지 않는다.
  const modeChanged = submit !== props.submit;
  const contextId = modeChanged ? id + "-mode" : props.reviewTextId + "-context";
  const currentContext = props.context + " · " + t(submit ? "automation.history.enter" : "automation.history.type");
  const [report, setReport] = useState<Report>();
  // 원안 점수는 같은 검토 ID 안에서 유지한다. 수정하면 검증 결과와 적용 권한만 무효화한다.
  const [scores, setScores] = useState<Report["rows"]>([]);
  const [error, setError] = useState<ReviewError>();
  const [pending, setPending] = useState<AutomationFieldAction>();
  const [refreshing, setRefreshing] = useState(false);
  const busy = !!pending;
  const toggle = useRef<HTMLButtonElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const applyButton = useRef<HTMLButtonElement>(null);
  const previousValidation = useRef(props.validationKey);
  const helpButton = useRef<HTMLButtonElement>(null);
  const helpClose = useRef<HTMLButtonElement>(null);
  const helpOrigin = useRef<HTMLElement | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  useLayoutEffect(() => {
    const close = helpClose.current;
    if (!helpOpen || !close) return;
    close.focus({ preventScroll: true });
    props.scrollControl(close, "if-needed");
  }, [helpOpen, props.scrollControl]);
  const running = useRef<{ action: AutomationFieldAction } | null>(null);
  // 요청 중에는 검토 칸이 실제로 비활성화된다. 초점이 빠져나가면 Esc가 이 섹션에 닿지 않으므로
  // 시작 전에 섹션으로 옮겨 두고, 응답 뒤 사용자가 옮기지 않았다면 되돌린다.
  const parked = useRef<{ section: HTMLElement; target: HTMLElement } | null>(null);
  const accepted = choices.filter(c => c.kind === "accept").length;
  const edited = choices.filter(c => c.kind === "edit").length;
  const rejected = choices.length - accepted - edited;
  const sensitive = choices.some(masked);
  const issue = sensitive ? "sensitive" : report?.issue;
  const problemId = error ? id + "-error" : issue ? id + "-issue" : undefined;
  const errorRow = error?.kind === "editConflict" ? error.rows[0] : error?.row;
  const invalidRow = choices.findIndex((choice, i) =>
    (choice.kind === "edit" && choice.text === "[redacted]") || report?.rows[i]?.issue);
  const overflowRow = props.open && invalidRow < 0 && report?.issue === "length" && report.bytes > report.limit
    ? firstOverLimit(report, choices) : -1;
  const overflowMessage = report && overflowRow >= 0 ? t("automation.fields.totalLength", {
    n: overflowRow + 1, bytes: report.bytes, limit: report.limit, excess: report.bytes - report.limit,
  }) : undefined;
  // 전체 제외 등 결과만 비어 있는 경우에는 첫 선택 칸부터 다시 검토한다.
  const recoveryRow = errorRow ?? (invalidRow >= 0 ? invalidRow : issue === "empty" ? 0 : overflowRow);
  const recoveryChoice = choices[recoveryRow];
  const recoveryControl = recoveryChoice?.kind !== "edit" ? "choice"
    : recoveryChoice.text === "[redacted]" ? "reset" : "edit";
  const locked = props.disabled || busy;
  const applying = pending === "apply" || !!props.applying;
  const undoLocked = props.disabled || (busy && pending !== "preview");
  const changed = choices.flatMap((choice, i) =>
    choice.kind === "accept" || (choice.kind === "edit" && choice.text === lines[i]) ? [] : [i]);
  const modified = changed.length > 0 || modeChanged;
  // 새 제안과 비교할 수 있도록 직접 고친 줄만 남긴다. 선택·검증·Undo는 이 검토본에만 속한다.
  useLayoutEffect(() => {
    if (!props.open) return;
    const edits = choices.flatMap((choice, i) =>
      choice.kind === "edit" && !masked(choice) && choice.text !== lines[i]
        ? [{ line: i + 1, text: choice.text }] : []);
    const previous = modified && !choices.some(masked) ? {
      lines: choices.map((choice, i) =>
        choice.kind === "reject" ? null : choice.kind === "edit" ? choice.text : lines[i]!),
      submit,
    } : undefined;
    props.onModified(modified, edits, previous);
  }, [props.open, modified, props.onModified, choices, lines, submit]);
  const confidence = useMemo(() => scores.map(score =>
    t("automation.fields.score", { score: score.confidence, yes: score.accepted, no: score.misses })), [scores, t]);
  function invalidate() {
    setReport(undefined);
    setError(undefined);
    typing.current = null;
  }

  function remember(step: UndoStep) {
    if (step.kind === "line" && omitFromHistory(step.before)) return;
    if (step.kind === "cancel" && step.choices.some(omitFromHistory)) {
      setHistory([]);
    } else {
      // 취소는 기존 32단계를 보존한다. 원안을 다시 열어 새 편집을 시작하면 이전 분기를 버린다.
      setHistory(prev => step.kind === "cancel" ? [...(canceled ? [] : prev), step]
        : [...(canceled ? [] : prev.slice(1 - undoLimit)), step]);
    }
  }

  function change(i: number, choice: Choice, input = false) {
    if (running.current?.action === "preview" && recoverChangedFields()) return;
    let before = choices[i]!;
    if (input && before.kind === "edit" && choice.kind === "edit" && before.text === choice.text) return;
    // 검증 결과를 지우면 다른 줄도 다시 그려진다. input 이벤트 없이 고친 표시값을 먼저 보존한다.
    const fields = edited > (input ? 1 : 0) ? readFields(input ? i : undefined) : undefined;
    let priorHistory = history;
    if (fields) {
      if (!input && before.kind === "edit" && fields.next[i]?.kind === "edit") before = maskSplitSecrets(lines, fields.next)[i]!;
      const edits = fields.steps.filter(step => step.kind === "line" && step.index !== i);
      if (edits.length) {
        typing.current = null;
        priorHistory = [...history, ...edits].slice(-undoLimit);
        setHistory(priorHistory);
      }
    }
    const next = maskSplitSecrets(lines, (fields?.next ?? choices).map((old, index) => index === i ? choice : old));
    // 입력이 원점으로 돌아오면 32단계 한도 때문에 밀려난 첫 항목까지 복원한다.
    const group = input && typing.current?.index === i ? typing.current : null;
    const last = history.at(-1);
    invalidate();
    if (next.some((c, index) => masked(c) && !masked(choices[index]!))) {
      setHistory(prev => withoutMaskedLines(prev, next));
    } else if (group && last?.kind === "line" && last.index === i &&
        last.before.kind === "edit" && choice.kind === "edit" && last.before.text === choice.text) {
      setHistory(group.history);
    } else {
      if (!group) remember({ kind: "line", index: i, before });
      if (input) typing.current = group ?? { index: i, history: priorHistory };
    }
    setChoices(next);
  }

  function undoEdit(position = history.length - 1) {
    const step = history[position];
    if (!step || undoLocked || !discardPreview()) return;
    invalidate();
    setHistory(prev => prev.filter((_, index) => index !== position));
    if (step.kind === "cancel") {
      setChoices(step.choices);
      setSubmit(step.submit);
      props.onOpen(true);
      const index = step.choices.findIndex(c => c.kind !== "accept");
      undoFocus.current = index < 0 && step.submit !== props.submit ? id + "-submit"
        : id + "-" + (Math.max(0, index) + 1) + "-choice";
    } else {
      // 입력 이벤트 없이 바뀐 표시값을 보존하고 되돌릴 줄이나 Enter 설정만 이력으로 교체한다.
      const fields = readFields();
      let edits = fields.steps;
      if (step.kind === "submit") {
        setSubmit(step.before);
        undoFocus.current = id + "-submit";
        if (!fields.rows.length) return;
      } else {
        fields.next[step.index] = step.before;
        edits = edits.filter(edit => edit.kind === "line" && edit.index !== step.index);
        if (fields.nextSubmit !== submit) {
          edits.push({ kind: "submit", before: submit });
          setSubmit(fields.nextSubmit);
        }
        undoFocus.current = id + "-" + (step.index + 1) + "-choice";
      }
      const next = maskSplitSecrets(lines, fields.next);
      if (edits.length) setHistory(prev => [...prev, ...edits].slice(-undoLimit));
      if (next.some(masked)) setHistory(prev => withoutMaskedLines(prev, next));
      setChoices(next);
    }
  }

  function finishTyping() {
    typing.current = null;
  }

  // 다른 줄을 건너뛰어도 이벤트는 마지막으로 커밋된 선택과 Undo 이력을 사용한다.
  const actions = useRef({ change, undoEdit, finishTyping });
  useLayoutEffect(() => {
    actions.current = { change, undoEdit, finishTyping };
  });

  function toggleHelp(from: HTMLElement) {
    if (helpOpen) {
      const origin = helpOrigin.current;
      helpOrigin.current = null;
      setHelpOpen(false);
      (origin?.isConnected && !origin.matches(":disabled") ? origin : helpButton.current)?.focus();
    } else {
      helpOrigin.current = from;
      setHelpOpen(true);
    }
  }

  function discardPreview() {
    // 검증은 읽기 전용이다. 응답을 기다리지 않고 버리되 이미 요청한 적용·되돌리기는 끝까지 확인한다.
    if (running.current && running.current.action !== "preview") return false;
    running.current = null;
    setPending(undefined);
    return true;
  }

  // 정책이 바뀌면 검증만 폐기한다. 진행 중인 적용·복원과 줄별 Undo는 그대로 둔다.
  useLayoutEffect(() => {
    if (previousValidation.current === props.validationKey) return;
    previousValidation.current = props.validationKey;
    if (!props.open || !discardPreview()) return;
    setScores([]);
    setReport(undefined);
    if (sensitive || (!report && pending !== "preview")) return;
    setError({ kind: "policyChanged" });
    const active = document.activeElement;
    if (active === applyButton.current || document.getElementById(id + "-changes")?.contains(active)) {
      previewButton.current?.focus();
    }
  }, [props.validationKey, props.open, id, pending, report, sensitive]);

  // 요청이 끝나면 비활성화로 옮겨 둔 초점을 원래 위치로 되돌린다. 스크롤 효과보다 먼저 돈다.
  useLayoutEffect(() => {
    if (!pending) resumeFocus();
  }, [pending, error]);

  // 변경 목록이 버튼 위에 펼쳐져도 키보드 초점이 보이게 한다. 응답 전에 다른 곳으로
  // 이동했다면 현재 위치를 유지하고, 다음 동작인 적용으로 초점을 옮기지 않는다.
  useLayoutEffect(() => {
    const button = previewButton.current;
    if (button && document.activeElement === button && !pending && (report || error)) {
      props.scrollControl(button, "if-needed");
    }
  }, [report, error, pending, props.scrollControl]);

  function cancelComparison() {
    setKeepPrevious(true);
    toggle.current?.focus();
  }

  function cancelEditing() {
    if (applying || props.awaitingReview || !discardPreview()) return;
    const { next, rows, nextSubmit } = readFields();
    if (!sensitive && (rows.length || nextSubmit !== submit)) {
      remember({ kind: "cancel", choices: maskSplitSecrets(lines, next), submit: nextSubmit });
    } else if (!canceled && (edited || rejected || modeChanged || history.length)) {
      remember({ kind: "cancel", choices, submit });
    }
    typing.current = null;
    setHelpOpen(false);
    helpOrigin.current = null;
    setChoices(initial());
    setSubmit(props.submit);
    setScores([]);
    setError(undefined);
    setReport(undefined);
    props.onOpen(false);
    toggle.current?.focus();
  }

  // setRangeText 등은 input 이벤트 없이도 표시값을 바꾼다. 요청을 시작한 렌더의
  // choices와 submit을 기준으로 비교하고 달라진 값은 새 편집으로만 받아들인다.
  function readFields(typingIndex?: number) {
    const next = choices.slice();
    const rows: number[] = [];
    const steps: UndoStep[] = [];
    const enter = document.getElementById(id + "-submit") as HTMLInputElement | null;
    let incomplete = !enter;
    for (const [i, before] of choices.entries()) {
      // 타이핑 중인 줄은 이벤트 값으로 처리하고 다른 수정 칸만 읽는다.
      if (typingIndex !== undefined && (i === typingIndex || before.kind !== "edit")) continue;
      const prefix = id + "-" + (i + 1);
      const input = before.kind === "edit" ? document.getElementById(prefix + "-edit") as HTMLTextAreaElement | null : null;
      const kind = typingIndex !== undefined ? before.kind
        : (document.getElementById(prefix + "-choice") as HTMLSelectElement | null)?.value;
      if ((before.kind === "edit" && !input) || (kind !== "accept" && kind !== "reject" && kind !== "edit")) {
        incomplete = true;
        continue;
      }
      // 가려진 줄의 읽기 전용 빈 칸은 사용자가 지운 값이 아니다.
      if (before.kind === "edit" && !masked(before) && input && input.value !== before.text) {
        next[i] = { kind: "edit", text: auditText(input.value) };
      } else if (kind !== before.kind) {
        next[i] = kind === "edit" ? { kind, text: lines[i]! } : { kind };
      } else {
        continue;
      }
      rows.push(i);
      if (!omitFromHistory(before)) steps.push({ kind: "line", index: i, before });
    }
    const nextSubmit = props.submit && (enter?.checked ?? submit);
    return { next, rows, steps, nextSubmit, incomplete };
  }

  function recoverChangedFields(fields = readFields()): boolean {
    const { next, rows, steps, nextSubmit, incomplete } = fields;
    if (!incomplete && !rows.length && nextSubmit === submit) return false;
    const duringPreview = running.current?.action === "preview";
    if (duringPreview) discardPreview();
    if (nextSubmit !== submit) steps.push({ kind: "submit", before: submit });
    const safe = maskSplitSecrets(lines, next);
    const hidden = safe.some(masked);
    invalidate();
    setChoices(safe);
    setSubmit(nextSubmit);
    setHistory(prev => {
      const updated = [...(canceled ? [] : prev), ...steps].slice(-undoLimit);
      return hidden ? withoutMaskedLines(updated, safe) : updated;
    });
    if (!hidden) {
      setError(incomplete ? { kind: "failure" } : { kind: "editConflict", rows, submit: nextSubmit !== submit, duringPreview });
      if (!duringPreview) previewButton.current?.focus({ preventScroll: true });
    }
    return true;
  }

  // 요청이 시작되면 검토 칸 전체가 실제로 비활성화된다. 초점이 빠져나가면 Esc가 이 섹션에
  // 닿지 않아 편집 취소로 갈 수 없으므로, 시작 전에 초점을 섹션으로 옮겨 둔다.
  function parkFocus() {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    const section = active.closest<HTMLElement>("section.automation-fields");
    if (!section || active === section || active === toggle.current) return;
    parked.current = { section, target: active };
    section.focus({ preventScroll: true });
  }

  // 응답 뒤 다시 켜질 때, 사용자가 다른 곳으로 옮기지 않았다면 원래 위치로 되돌린다.
  function resumeFocus() {
    const focus = parked.current;
    parked.current = null;
    if (!focus) return;
    // 적용 중 부모가 원안으로 옮긴 초점만 실패 후 재검증 단추로 돌린다.
    if (focus.target === applyButton.current && (error?.kind === "failure" || error?.kind === "mismatch") &&
        document.activeElement === document.getElementById(props.reviewTextId)?.parentElement) {
      previewButton.current?.focus();
      return;
    }
    if (document.activeElement !== focus.section) return;
    if (focus.target.isConnected && !focus.target.matches(":disabled")) focus.target.focus({ preventScroll: true });
  }

  async function run(action: AutomationFieldAction) {
    const { client } = props;
    if (!client.automationFields || locked || running.current || sensitive) return;
    const mutation = action !== "preview";
    if (action === "apply" && (!report?.text || report.issue || !props.open)) return;
    if (action !== "undo" && props.open && recoverChangedFields()) return;
    parkFocus();
    const finish = mutation ? beginFieldMutation(client, props.rule, props.session, props.review) : undefined;
    if (mutation && !finish) {
      // 목록에 이 검토본이 없거나 이미 처리 중이면 요청을 보내지 않는다. 아무 일도 일어나지
      // 않으면 왜 멈췄는지 알 수 없으므로 다시 시도할 방법을 알려 준다.
      setError({ kind: "stale" });
      resumeFocus();
      return;
    }
    typing.current = null;
    const request = { action };
    running.current = request;
    // 응답으로 다시 그리면 React가 표시값을 이전 값으로 되돌린다. 성공·실패 모두
    // 그 전에 확인하되 취소된 요청은 새 편집본의 값을 읽거나 초점을 옮기지 않는다.
    const ignoreResponse = () => running.current !== request ||
      (action === "preview" && previewButton.current !== null && recoverChangedFields());
    let committed = false;
    if (mutation) props.onMutation("pending");
    setPending(action);
    setError(undefined);
    try {
      const result = await client.automationFields({
        rule_id: props.rule, session_id: props.session, review_id: props.review, action,
        choices: action === "undo" ? [] : choices, submit: action !== "undo" && submit,
      });
      if (ignoreResponse()) return;
      committed = mutation && result?.issue === null;
      const invalid = reportError(result, action === "undo" ? undefined : { lines, choices, submit });
      if (invalid) {
        setReport(undefined);
        setScores([]);
        setError(action === "undo" ? { kind: "failure" } : invalid);
      } else if (result.issue === "sensitive" || (result.text && auditText(result.text) === "[redacted]")) {
        // A marker and its value can also span multiple lines.
        setHistory([]);
        setChoices(prev => prev.map(c => c.kind === "edit" ? { kind: "edit", text: "[redacted]" } : c));
        setReport({ ...result, text: null, issue: "sensitive" });
      } else if (mutation && !result.issue) {
        // 적용 응답은 다음 적용을 허용하는 검증 결과가 아니다. 목록에서 새 검토본을 확인한다.
        setReport(undefined);
      } else {
        setReport(result);
        if (action === "preview") setScores(result.rows);
      }
    } catch {
      if (ignoreResponse()) return;
      setReport(undefined);
      setError({ kind: "failure" });
    } finally {
      if (finish) {
        // Lost replies may already have committed. Reconcile, never repeat.
        await refreshReviewIfCurrent(client).catch(() => setError({ kind: "failure" }));
        finish(committed);
        if (!committed) props.onMutation("failed");
      }
      if (running.current === request) {
        running.current = null;
        setPending(undefined);
      }
    }
  }

  // 새 선택과 입력란이 함께 렌더된 뒤 기존 검증 경로로 미리보기만 요청한다.
  useLayoutEffect(() => {
    if (!previewSelection.current || !props.open) return;
    previewSelection.current = false;
    toggle.current?.focus();
    void run("preview");
  });

  // Esc 처리 컨테이너. 요청 중 초점을 받아 두므로 초점 가능하게 한다(탭 순서에는 들지 않는다).
  return <section ref={props.sectionRef} tabIndex={-1} className="automation-fields" aria-label={t("automation.fields.open") + " · " + currentContext}
    onKeyDown={event => {
      if (props.awaitingReview || event.defaultPrevented || event.repeat ||
        event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      const target = event.target as HTMLElement;
      if (event.key.toLowerCase() === "z" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey &&
          history.length && !undoLocked && !helpOpen && !target.isContentEditable &&
          !target.closest('textarea, input:not([type="checkbox"]), [role="textbox"]')) {
        event.preventDefault();
        event.stopPropagation();
        undoEdit();
        return;
      }
      if (event.key === "Escape" && props.previousEdits && !keepPrevious) {
        event.preventDefault();
        event.stopPropagation();
        cancelComparison();
        return;
      }
      if (!props.open) return;
      if (event.key === "?" && !event.ctrlKey && !event.metaKey && !event.altKey &&
          !target.isContentEditable && !target.closest('textarea, input:not([type="checkbox"]), [role="textbox"]')) {
        event.preventDefault();
        event.stopPropagation();
        toggleHelp(target);
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (helpOpen) {
        event.stopPropagation();
        toggleHelp(target);
        return;
      }
      // 첫 Esc는 편집값을 보존하고 취소 단추로 이동한다.
      if (event.target !== toggle.current) toggle.current?.focus();
      else cancelEditing();
    }}>
    {props.awaitingReview && <>
      <span id={appliedId} role="status">{t(props.applied ? "automation.fields.awaitingUndo" : "automation.fields.awaitingApply")}</span>
      <button type="button" aria-describedby={props.reviewTextId + "-status " + appliedId}
        aria-disabled={refreshing} aria-busy={refreshing} onClick={() => {
          if (refreshing) return;
          setRefreshing(true);
          void refreshReviewIfCurrent(props.client).finally(() => setRefreshing(false));
        }}>{t("automation.fields.reload")}</button>
    </>}
    {props.previousEdits && <PreviousFieldEdits edits={props.previousEdits} firstEditRef={firstPreviousEdit} hintId={id + "-replacement"}
      hint={t(keepPrevious ? "automation.fields.kept" : "automation.fields.replaceHint")} />}
    {props.previous && !props.previousEdits && <p id={id + "-replacement"}>{t("automation.fields.replaceSelectionHint")}</p>}
    {props.previous && !keepPrevious && !props.applied && !props.awaitingReview &&
      <ProposalSelection lines={lines} previous={props.previous.lines} disabled={locked}
        onSelect={next => {
          setChoices(next);
          setSubmit(props.submit && !!props.previous?.submit);
          previewSelection.current = true;
          props.onOpen(true);
        }} />}
    {props.applied ? <>
      {!props.awaitingReview && <span id={appliedId} role="status">{t("automation.fields.applied")}</span>}
      <button type="button" aria-busy={pending === "undo"} aria-describedby={[contextId, props.reviewTextId, appliedId, problemId].filter(Boolean).join(" ")}
        disabled={locked} onClick={() => void run("undo")}>{t("automation.fields.undo")}</button>
    </> : <button ref={toggle} type="button" aria-expanded={props.open} aria-controls={id}
      aria-describedby={props.previousEdits || props.previous ? contextId + " " + id + "-replacement" : props.open ? contextId + " " + id + "-hint" : contextId}
      hidden={props.awaitingReview}
      aria-keyshortcuts={props.open && !helpOpen && !props.awaitingReview ? "Escape" : undefined}
      disabled={props.open ? applying : props.disabled}
      aria-disabled={props.open ? applying : props.disabled}
      onKeyDown={event => {
        if (event.key === "Enter" && event.repeat) event.preventDefault();
      }}
      onClick={() => {
        // 적용·되돌리기는 끝까지 확인해야 한다. 화면에 그리기 전의 요청까지 실제로 막는다.
        if (keepPrevious) {
          // 같은 버튼이 전체 적용으로 바뀌므로 이어진 Enter로 이전 수정이 사라지지 않게 한다.
          firstPreviousEdit.current?.focus();
          setKeepPrevious(false);
        } else if (props.open) {
          if (pending === "apply" || running.current?.action === "apply") return;
          cancelEditing();
        } else if (!running.current && !props.disabled) {
          props.onOpen(true);
          void run("preview");
        }
      }}>{t(keepPrevious ? "automation.fields.compareAgain" : props.previousEdits || props.previous ? "automation.fields.useProposal"
        : props.open ? "automation.fields.close" : "automation.fields.open")}</button>}
    {props.previousEdits && !keepPrevious && <button type="button" aria-describedby={id + "-replacement"}
      aria-keyshortcuts="Escape" onClick={cancelComparison}>{t("automation.form.cancel")}</button>}
    <div id={id} hidden={!props.open || props.awaitingReview}>
      {props.open && <>
        <p id={id + "-hint"}>{t("automation.fields.hint")} {t("automation.fields.prior")} {t("automation.fields.escape")}</p>
        {split.length > 32 && <p>{t("automation.fields.block")}</p>}
        {lines.map((line, i) => (
          <ReviewLine key={i} id={id} index={i} line={line} choice={choices[i]!} row={report?.rows[i]}
            emptyResultId={!error && issue === "empty" && invalidRow < 0 && i === recoveryRow ? problemId : undefined}
            score={confidence[i]} message={error?.kind === "editConflict" && error.rows.includes(i)
              ? t("automation.fields.changedInput") : i === errorRow ? t("automation.fields.invalidResult")
              : i === overflowRow ? overflowMessage : undefined}
            lineUndo={lastLineStep.get(i)} locked={locked} undoLocked={undoLocked} actions={actions} t={t} />
        ))}
        <label htmlFor={id + "-submit"}><input type="checkbox" id={id + "-submit"}
          aria-describedby={error?.kind === "editConflict" && error.submit ? id + "-hint " + problemId : id + "-hint"}
          checked={submit} disabled={locked || !props.submit}
          onChange={e => {
            // Enter 설정을 바꾸며 다시 그리기 전에 input 이벤트가 없던 줄 편집도 보존한다.
            const fields = readFields();
            if (running.current?.action === "preview" || fields.rows.length || fields.incomplete) {
              if (recoverChangedFields(fields)) return;
            }
            remember({ kind: "submit", before: submit });
            invalidate();
            setSubmit(e.target.checked);
          }} />
          {t("automation.fields.enter")}</label>
        <p role="status" id={id + "-summary"} aria-atomic="true">
          {modeChanged && <><span id={id + "-mode"}>{currentContext}</span> · </>}
          {t("automation.fields.summary", { accepted, edited, rejected })}
          {!busy && !report && !error && !sensitive && " · " + t("automation.fields.recheck")}
        </p>
        {modified && <section className="automation-field-diff" id={id + "-changes"} aria-labelledby={id + "-diff"}>
          <strong id={id + "-diff"}>{t("automation.fields.diff")}</strong>
          <ul>
            {changed.map(i => {
              const choice = choices[i];
              return <li key={i}>
                <strong>{t("automation.fields.line", { n: i + 1 })}</strong>
                <small>{confidence[i]}</small>
                <div id={id + "-" + (i + 1) + "-change"}>
                  <div>{t("automation.fields.before")} <del>{auditText(lines[i]) || t("automation.fields.blank")}</del></div>
                  {choice.kind === "edit"
                    ? <div>{t("automation.fields.after")} <ins>{auditText(choice.text)}</ins></div>
                    : <div>{t("automation.fields.removed")}</div>}
                </div>
                <button type="button" disabled={locked} aria-describedby={id + "-" + (i + 1) + "-change"}
                  onClick={() => {
                    change(i, { kind: "accept" });
                    // 변경 목록이 사라지므로 해당 줄의 선택 칸에서 검토를 이어간다.
                    document.getElementById(id + "-" + (i + 1) + "-choice")?.focus();
                  }}>{t("automation.fields.restoreLine", { n: i + 1 })}</button>
              </li>;
            })}
            {modeChanged && <li>{t("automation.fields.noEnter")}</li>}
          </ul>
        </section>}
        <div role="status" aria-atomic="true">
          {report?.text && <>
            <strong id={id + "-result"}>{t("automation.fields.result", { bytes: report.bytes })} · {t(report.submit ? "automation.history.enter" : "automation.history.type")}</strong>
            <pre id={id + "-text"} tabIndex={0} role="group" aria-labelledby={id + "-result"}>{report.text}</pre>
            {report.confirmation && <p id={id + "-confirm"}>{t("automation.fields.confirm")}</p>}
          </>}
        </div>
        <button type="button" ref={previewButton} aria-describedby={[!modeChanged && contextId, id + "-summary", problemId].filter(Boolean).join(" ")}
          disabled={locked || sensitive} aria-disabled={locked || sensitive}
          onClick={() => {
            if (locked || sensitive) return;
            void run("preview");
          }}>{t("automation.fields.preview")}</button>
        <button type="button" ref={applyButton} className="primary" aria-busy={pending === "apply"} disabled={locked || !report?.text || !!report.issue || sensitive}
          aria-label={`${t("automation.fields.apply")} · ${props.context}`}
          aria-details={modified ? id + "-changes" : undefined}
          aria-describedby={[!modeChanged && contextId, id + "-summary", modified && id + "-diff", report?.text && id + "-result", report?.text && id + "-text",
            report?.text && report.confirmation && id + "-confirm", error?.kind === "failure" && problemId].filter(Boolean).join(" ")}
          onClick={() => void run("apply")}>{t("automation.fields.apply")}</button>
        {!canceled && history.length > 0 && <button type="button" aria-keyshortcuts="Control+Z Meta+Z" disabled={undoLocked}
          aria-describedby={id + "-summary"} onClick={() => undoEdit()}>
          {t("automation.fields.undoEdit", { n: history.length })}
        </button>}
        <button type="button" ref={helpButton} aria-keyshortcuts="?" aria-expanded={helpOpen}
          aria-controls={helpOpen ? id + "-help" : undefined} onClick={event => toggleHelp(event.currentTarget)}>
          ? {t("automation.fields.help")}
        </button>
        {helpOpen && <div role="note" id={id + "-help"} aria-label={t("automation.fields.help")}>
          <p id={id + "-steps"}>{t("automation.fields.steps")} {t("automation.fields.undoHint")} {t("automation.fields.prior")}</p>
          <button type="button" ref={helpClose} aria-keyshortcuts="Escape" aria-describedby={id + "-steps"}
            onClick={event => toggleHelp(event.currentTarget)}>{t("shortcutHelp.close")}</button>
        </div>}
      </>}
    </div>
    {canceled && <button type="button" aria-controls={id}
      aria-keyshortcuts="Control+Z Meta+Z" disabled={undoLocked} onClick={() => undoEdit()}>
      {t("automation.fields.undoCancel")}
    </button>}
    {busy && <span role="status">{t("automation.fields.busy")}</span>}
    {error ? <p role="alert" id={id + "-error"}>
      {error.kind === "editConflict" && error.duringPreview
        ? t("automation.fields.previewConflict") : t(`automation.fields.${error.kind}`)}
      {error.kind === "failure" && props.open && !locked && !sensitive && " " + t("automation.fields.recheck")}
    </p>
      : issue && <p role="alert" id={id + "-issue"}>{overflowMessage ?? t(`automation.fields.${issue}`)}</p>}
    {props.open && (error ? errorRow !== undefined : !!issue) && recoveryRow >= 0 &&
      <button type="button" disabled={locked} aria-describedby={problemId}
        onClick={() => props.onFocusIssue(document.getElementById(`${id}-${recoveryRow + 1}-${recoveryControl}`))}>
        {t("automation.fields.goTo", { n: recoveryRow + 1 })}
      </button>}
  </section>;
}

// 한 줄을 입력할 때 바뀌지 않은 선택 칸의 옵션과 원안은 다시 처리하지 않는다.
const ReviewLine = memo(function ReviewLine({
  id, index: i, line, choice, row, score, message, emptyResultId, lineUndo, locked, undoLocked, actions, t,
}: {
  id: string;
  index: number;
  line: string;
  choice: Choice;
  row?: Report["rows"][number];
  score?: string;
  message?: string;
  emptyResultId?: string;
  lineUndo?: number;
  locked: boolean;
  undoLocked: boolean;
  actions: { current: {
    change: (index: number, choice: Choice, input?: boolean) => void;
    undoEdit: (position: number) => void;
    finishTyping: () => void;
  } };
  t: ReturnType<typeof useI18n>["t"];
}) {
  const n = i + 1;
  const description = id + "-" + n;
  const rowIssue = masked(choice) ? "sensitive" : row?.issue;
  const issue = message ?? (rowIssue && t(`automation.fields.${rowIssue}`));
  return <fieldset disabled={undoLocked}>
    <legend>{t("automation.fields.line", { n })}</legend>
    <code id={description + "-source"}>{auditText(line) || t("automation.fields.blank")}</code>
    <label htmlFor={description + "-choice"}>
      {t("automation.fields.choice", { n })}
      <select id={description + "-choice"} disabled={locked} value={choice.kind}
        aria-describedby={[description + "-source", description, emptyResultId].filter(Boolean).join(" ")}
        aria-invalid={!!issue && choice.kind !== "edit"}
        aria-errormessage={issue && choice.kind !== "edit" ? description + "-issue" : undefined}
        onChange={e => actions.current.change(i, e.target.value === "edit" ? { kind: "edit", text: line }
          : e.target.value === "reject" ? { kind: "reject" } : { kind: "accept" })}>
        <option value="accept">{t("automation.fields.accepted")}</option>
        <option value="edit">{t("automation.fields.edited")}</option>
        <option value="reject">{t("automation.fields.rejected")}</option>
      </select>
    </label>
    {choice.kind === "edit" && <label className="automation-field-edit" htmlFor={description + "-edit"}>
      {t("automation.fields.edit", { n })}
      <textarea id={description + "-edit"} disabled={locked} rows={2} autoComplete="off" spellCheck={false}
        readOnly={choice.text === "[redacted]"}
        aria-invalid={!!issue} aria-describedby={description + "-source " + description}
        aria-errormessage={issue ? description + "-issue" : undefined}
        value={choice.text === "[redacted]" ? "" : choice.text}
        onKeyDown={handleReviewTextKey}
        onBlur={() => actions.current.finishTyping()}
        onChange={e => actions.current.change(i, { kind: "edit", text: auditText(e.target.value) }, true)} />
    </label>}
    <div id={description}>
      {choice.kind === "edit" && choice.text === "[redacted]" &&
        <button type="button" id={description + "-reset"}
          aria-label={`${t("automation.fields.reset")} · ${t("automation.fields.line", { n })}`}
          aria-describedby={description + "-issue"} onClick={e => {
          const input = e.currentTarget.closest("fieldset")?.querySelector("textarea");
          actions.current.change(i, { kind: "edit", text: "" });
          input?.focus();
        }}>{t("automation.fields.reset")}</button>}
      {score && <small>{score}</small>}
      {issue ? <strong id={description + "-issue"}>{issue}</strong>
        : row && choice.kind !== "reject" && <small>{t("automation.fields.valid", { bytes: row.bytes })}</small>}
    </div>
    {lineUndo !== undefined && <button type="button" aria-controls={description + "-choice" + (choice.kind === "edit" ? " " + description + "-edit" : "")}
      aria-describedby={description + "-source"}
      onClick={() => actions.current.undoEdit(lineUndo)}>{t("automation.fields.undoLine", { n })}</button>}
  </fieldset>;
});
