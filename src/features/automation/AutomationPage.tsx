/**
 * 자동 입력 화면(전체 화면 — 배치 편집과 같은 머리): 왼쪽은 새 규칙·편집 폼, 오른쪽은 규칙
 * 목록(대상 터미널별 진행 상황)·한 번 예약·최근 기록.
 *
 * 진실 원본은 데몬이다. 목록은 automationStore·scheduleStore 캐시를 읽고, 화면이 떠 있는
 * 동안 2초마다 다시 읽는다 — 보류·감시 전환·다음 차례는 이벤트 없이 바뀐다. 폼은 화면
 * 상태지만 쓰다 만 것은 automationStore 초안으로 남는다 — 화면을 떠나도 돌아오면 이어 쓴다.
 *
 * 안전장치(승인·선택 메뉴, 비밀번호 칸, 치다 만 입력, 직접 입력 직후)는 데몬이 늘 지킨다 —
 * 여기서는 켜고 끄는 것이 아니라 무엇이 지켜지는지 알린다.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useI18n } from "../../i18n";
import { flashToast, useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError, type DaemonClient, type HandoffRule } from "../daemon/client";
import type { AutomationAiConfigResult } from "../../generated/AutomationAiConfigResult";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationTargetState } from "../../generated/AutomationTargetState";
import type { ScheduledCommand } from "../../generated/ScheduledCommand";
import { listLeaves } from "../terminal/splitTree";
import { armHandoffs, chooseHandoff, planHandoffs, type HandoffController } from "./quickHandoff";
import { handoffCandidates, handoffSource, supportsHandoffReservation, type HandoffCandidate, type HandoffSource } from "../terminal/handoff";
import { useHandoffRules } from "../terminal/autoHandoff";
import { agentDisplayName } from "../terminal/agentNames";
import { abbreviateHome } from "../terminal/displayPath";
import { useScheduleStore } from "../schedule/scheduleStore";
import { usePreferences } from "../../store/preferences";
import {
  countdownText,
  formatDuration,
  scheduleReasonText,
  scheduleStatusKey,
  toLocalInputValue,
  type TFunc,
} from "../schedule/scheduleText";
import {
  AUTOMATION_AGENTS,
  AUTOMATION_LIMITS,
  aiConnectionError,
  aiConnectionPauseReason,
  aiHost,
  automationReasonText,
  credentialFailureText,
  credentialStoreFailureOf,
  credentialStoreFailureInMessage,
  changeKey,
  endTimeText,
  holdNeedsAttention,
  outgoingFullText,
  outgoingPreview,
  ruleTitle,
  triggerSummary,
  type DurationUnit,
} from "./automationSpec";
import {
  defaultForm,
  formFromRule,
  formHasDraft,
  groupByTab,
  liveTerminals,
  nextLocalHour,
  oncePlan,
  ruleFormError,
  specFromForm,
  terminalLabels,
  TRIGGER_CHOICES,
  type AgentMode,
  type AutomationFormState,
  type LiveTerminal,
  type TextMode,
} from "./automationForm";
import { HandoffModelSettings } from "../terminal/HandoffModelFields";
import { isUnknownMethod, useAutomationStore } from "./automationStore";
import "./automation.css";

/** 화면이 떠 있는 동안 목록을 다시 읽는 주기. */
const POLL_MS = 2_000;
/** 카운트다운 갱신 주기. */
const NOW_TICK_MS = 1_000;
/** "삭제"를 한 번 더 누르기를 기다리는 시간. */
const DELETE_CONFIRM_MS = 4_000;
const HISTORY_LIMIT = 1000;
const ONCE_HISTORY_LIMIT = 10;
/** 끝낼 시각 바로 고르기(지금부터). "아침 7시"는 따로. */
const END_QUICK: ReadonlyArray<readonly [string, number]> = [
  ["schedule.quick.1h", 60 * 60 * 1_000],
  ["automation.form.endAt.3h", 3 * 60 * 60 * 1_000],
  ["automation.form.endAt.8h", 8 * 60 * 60 * 1_000],
];

const ONCE_QUICK: ReadonlyArray<readonly [string, number]> = [
  ["schedule.quick.1m", 60 * 1_000],
  ["schedule.quick.5m", 5 * 60 * 1_000],
  ["schedule.quick.30m", 30 * 60 * 1_000],
  ["schedule.quick.1h", 60 * 60 * 1_000],
];

/** 화면이 쓰는 클라이언트(시험 주입 seam). */
export type AutomationPageClient = Pick<
  DaemonClient,
  | "automationCreate"
  | "automationList"
  | "automationUpdate"
  | "automationDelete"
  | "automationAiGet"
  | "automationAiSet"
  | "automationAiClear"
  | "automationAiTest"
  | "automationAiModels"
  | "scheduleCreate"
  | "scheduleList"
  | "scheduleCancel"
>;

/** AI가 작성으로 바꿀 때 채우는 안전한 기본 최대 횟수(비어 있을 때만). */
const AI_DEFAULT_MAX_FIRES = "20";

/** 연결 주소 바로 고르기(OpenAI 호환 API). 로컬 서버는 키 없이 부른다. */
const AI_URL_PRESETS: ReadonlyArray<readonly [string, string]> = [
  ["OpenAI", "https://api.openai.com/v1"],
  ["OpenRouter", "https://openrouter.ai/api/v1"],
  ["Ollama", "http://localhost:11434/v1"],
  ["LM Studio", "http://localhost:1234/v1"],
];

/** 모델 목록을 불러온 상태(AI 연결 폼). */
type ModelListState =
  | { status: "idle" | "loading" }
  | { status: "ok"; list: string[] }
  | { status: "fail"; message: string };

/** 모델 드롭다운에서 "직접 입력…"을 뜻하는 값(모델 id와 겹치지 않게 제어 문자로 시작). */
const MANUAL_MODEL = "\u0000manual";

/** 직접 입력으로 멈춘 뒤 다시 돌기까지 고를 수 있는 시간(0 = 다시 돌지 않음). */
const RESUME_AFTER_INPUT_CHOICES = [30_000, 60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000, 0];

/** 고를 수 있는 시간 — 저장된 값이 목록에 없으면 그것도 넣는다. */
function resumeChoices(current: string): number[] {
  const value = Number(current);
  if (!Number.isFinite(value) || RESUME_AFTER_INPUT_CHOICES.includes(value)) return RESUME_AFTER_INPUT_CHOICES;
  return [...RESUME_AFTER_INPUT_CHOICES.slice(0, -1), value].sort((a, b) => a - b).concat(0);
}

/** 키 없이 부르는 로컬 서버(Ollama·LM Studio …)인가. */
function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname;
    return host === "localhost" || host === "[::1]" || host.startsWith("127.");
  } catch {
    return false;
  }
}

/** AI 연결을 읽은 상태(화면에서 "AI가 작성"을 처음 고를 때 읽는다). */
type AiConnectionState =
  | { status: "idle" | "loading" | "unsupported"; config: null }
  | { status: "ready"; config: AutomationAiConfig | null; supportsContinuous: boolean }
  | { status: "error"; config: null; error: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 키 저장·지우기 실패의 문구 — 저장소(키체인)가 거절했다면 원인과 할 일, 아니면 데몬 메시지 그대로. */
function keyStoreErrorText(error: unknown, action: "save" | "clear", t: TFunc): string {
  const failure = credentialStoreFailureOf(error);
  return failure
    ? credentialFailureText(action, failure, t)
    : t("automation.error.request", { message: messageOf(error) });
}

/** 연결 확인·모델 목록의 실패 문구 — 키체인이 저장된 키 읽기를 거절했다면 원인과 할 일, 아니면 데몬 문구 그대로. */
function resultFailureText(message: string | null | undefined, t: TFunc): string {
  const failure = credentialStoreFailureInMessage(message);
  return failure ? credentialFailureText("read", failure, t) : message ?? "";
}

type OnceOutcome =
  | { status: "scheduled"; label: string }
  | { status: "failed" | "unknown"; label: string; message: string };

function onceOutcome(label: string, result: PromiseSettledResult<unknown>): OnceOutcome {
  if (result.status === "fulfilled") return { status: "scheduled", label };
  const reason: unknown = result.reason;
  // schedule.create에는 멱등 키가 없어 응답 유실 후에는 예약 여부를 단정할 수 없다.
  const rejected = reason instanceof RpcClientError &&
    !["DAEMON_UNAVAILABLE", "PROTOCOL_MISMATCH", "OUTCOME_UNKNOWN", "INPUT_OUTCOME_UNKNOWN"].includes(reason.code);
  return { status: rejected ? "failed" : "unknown", label, message: messageOf(reason) };
}

/** 화면을 떠나 그 터미널로 간다(목록의 터미널 이름을 누르면). */
function revealSession(sessionId: string): void {
  const state = useWorkbenchStore.getState();
  const pane = Object.values(state.panes).find((candidate) => candidate.sessionId === sessionId);
  if (!pane) return;
  const tab = state.tabs.find(
    (candidate) =>
      candidate.kind === "terminal" && candidate.root && listLeaves(candidate.root).some((leaf) => leaf.id === pane.leafId),
  );
  if (tab) state.setActiveTab(tab.id);
  state.setPage("terminal");
  state.focusPane(pane.leafId);
}

function readyAi(result: AutomationAiConfigResult): AiConnectionState {
  return { status: "ready", config: result.config ?? null, supportsContinuous: result.supports_continuous === true };
}

/** 요청 실패가 어느 규칙·"한 번" 항목의 것인지 — 오류는 그 항목 바로 옆에 보인다. */
const ruleErrorKey = (ruleId: string) => `rule:${ruleId}`;
const onceErrorKey = (scheduleId: string) => `once:${scheduleId}`;

export function AutomationPage({ client, handoffController }: {
  client: AutomationPageClient | null;
  handoffController?: HandoffController;
}): JSX.Element {
  const { t } = useI18n();
  const tabs = useWorkbenchStore((s) => s.tabs);
  const panes = useWorkbenchStore((s) => s.panes);
  const homeDir = useWorkbenchStore((s) => s.homeDir);
  const rules = useAutomationStore((s) => s.rules);
  const history = useAutomationStore((s) => s.history);
  const unsupported = useAutomationStore((s) => s.unsupported);
  const loadError = useAutomationStore((s) => s.error);
  const loaded = useAutomationStore((s) => s.loaded);
  // 목록 내용을 모르는 상태 — 첫 조회가 끝나기 전이거나, 조회가 실패해 보여 줄 캐시도 없을 때.
  // 이때는 "0개"·"규칙이 없습니다"라고 말하지 않는다(규칙이 사라진 것처럼 보인다).
  const listUnknown = !loaded || (loadError !== null && rules.length === 0);
  const scheduleItems = useScheduleStore((s) => s.items);
  const live = useMemo(() => liveTerminals(tabs, panes), [tabs, panes]);
  const handoffSources = useMemo(() => live.flatMap(terminal => {
    const pane = panes[terminal.leafId];
    if (pane?.phase !== "live" || !pane.agent || !supportsHandoffReservation(pane.agent.agent, pane.agent.session_source, true)) return [];
    const source = handoffSource(pane);
    return source?.pid != null ? [source] : [];
  }), [live, panes]);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const formHeadingRef = useRef<HTMLHeadingElement>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [onceOutcomes, setOnceOutcomes] = useState<Map<string, OnceOutcome> | null>(null);
  const [terminalQuery, setTerminalQuery] = useState("");
  // 쓰다 만 폼으로 돌아오면 고치던 규칙은 세부 설정부터 펼쳐 둔다.
  const [advancedOpen, setAdvancedOpen] = useState(() => useAutomationStore.getState().draft?.editingRuleId != null);
  const [error, setError] = useState<string | null>(null);
  // 규칙 요청(멈춤·다시·지금 보내기·삭제·한 번 취소)의 마지막 실패와 그 대상. 토스트는
  // 4초면 사라진다 — 놓치면 멈춘 줄 알고 AI가 계속 입력하므로, 방금 누른 버튼이 있는 그
  // 카드 안에 남긴다(목록을 스크롤했어도 카드는 누른 바로 그자리에 보인다).
  const [actionError, setActionError] = useState<{ key: string; message: string } | null>(null);
  // 사용자가 누른 "다시 시도"가 진행 중인가. 2초마다 도는 배경 조회에는 묶지 않는다 — 그러면
  // 데몬이 죽어 있는 동안 진행 중 안내와 버튼 비활성화가 주기적으로 떴다 사라진다.
  const [retrying, setRetrying] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  // 최근 기록을 한 규칙으로 거른다(규칙이 여럿 돌 때 한 규칙이 한 일을 따라가게).
  const [historyRuleId, setHistoryRuleId] = useState<string | null>(null);
  /**
   * 최근 기록을 펼쳤는가. 접혀 있으면 행을 그리지 않는다 — 기록은 1,000개까지 남고,
   * 화면은 카운트다운으로 1초마다 다시 그려진다.
   */
  const [historyOpen, setHistoryOpen] = useState(false);
  const [form, setForm] = useState<AutomationFormState>(() => {
    const saved = useAutomationStore.getState().draft;
    if (saved) return saved;
    const store = useWorkbenchStore.getState();
    const preselect =
      liveTerminals(store.tabs, store.panes).find((terminal) => terminal.leafId === store.automationLeafId) ?? null;
    return defaultForm(preselect, Date.now());
  });
  // 폼을 스토어 초안으로 남긴다 — 화면은 나갈 때마다 사라지므로. 쓴 글이 없으면 두지 않는다.
  useEffect(() => {
    useAutomationStore.setState({ draft: formHasDraft(form) ? form : null });
  }, [form]);
  const handoffRows = useHandoffRules((s) => s.rules);
  const formSources = useMemo(() => handoffSources.filter(source =>
    (form.targetKind === "all" || form.sessionIds.includes(source.sessionId))
    && (form.agentMode !== "only" || form.agents.includes(source.agent))),
  [handoffSources, form.targetKind, form.sessionIds, form.agentMode, form.agents]);
  const update = useCallback((patch: Partial<AutomationFormState>) => {
    setForm((current) => ({ ...current, ...patch }));
    setError(null);
    setOnceOutcomes(null);
  }, []);
  const [ai, setAi] = useState<AiConnectionState>({ status: "idle", config: null });
  const wantsAi = form.textMode === "ai" && form.trigger !== "once";
  // 한도 전환은 AI가 쓰는 규칙만 받는다(이어받는 CLI에 목표를 넘긴다). 멈춘 규칙에는 예약이 걸리지 않는다.
  const handoffBlocked = !wantsAi ? "automation.handoff.needsAi"
    : form.editingRuleId !== null && rules.find((r) => r.rule_id === form.editingRuleId)?.status !== "active"
      ? "automation.handoff.needsActive" : null;
  // 멈춘 규칙 카드의 "AI 연결"로 왔다 — 연결을 읽은 뒤 바로 고치는 칸을 펼치고 키 칸에 초점을 둔다.
  const [aiFix, setAiFix] = useState(false);

  // AI 연결은 "AI가 작성"을 고를 때 처음 읽는다(구 데몬은 모르는 메서드라고 답한다).
  useEffect(() => {
    if (!client || !wantsAi || ai.status !== "idle") return;
    setAi({ status: "loading", config: null });
    client.automationAiGet().then(
      (result) => setAi(readyAi(result)),
      (err: unknown) =>
        setAi(
          isUnknownMethod(err)
            ? { status: "unsupported", config: null }
            : { status: "error", config: null, error: messageOf(err) },
        ),
    );
  }, [ai.status, client, wantsAi]);

  // "AI가 작성"으로 바꾸면 맨 셸에 글이 들어가지 않게 AI CLI가 돌 때만, 횟수 상한이 없으면
  // 안전한 기본값을 둔다(둘 다 폼에 보이고 고칠 수 있다).
  const chooseTextMode = useCallback(
    (mode: TextMode) => {
      setForm((current) => ({
        ...current,
        textMode: mode,
        ...(mode === "ai" && current.textMode !== "ai"
          ? {
              agentMode: current.agentMode === "any" ? "anyAi" : current.agentMode,
              maxFires: current.maxFires.trim() === "" ? AI_DEFAULT_MAX_FIRES : current.maxFires,
            }
          : {}),
      }));
      setError(null);
    },
    [],
  );

  // 화면을 열면 제목에 초점을 둔다 — 어느 화면인지 읽히고, 숨은 터미널에 입력이 가지 않는다.
  useEffect(() => headingRef.current?.focus(), []);

  useEffect(() => {
    if (!client) return;
    const load = () => {
      void useAutomationStore.getState().refresh(client);
      void useScheduleStore.getState().refresh(client);
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [client]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  // 고른 터미널이 닫히면 선택에서 뺀다(데몬은 끝난 터미널을 대상으로 받지 않는다).
  useEffect(() => {
    setForm((current) => {
      const ids = current.sessionIds.filter((id) => live.some((terminal) => terminal.sessionId === id));
      return ids.length === current.sessionIds.length ? current : { ...current, sessionIds: ids };
    });
  }, [live]);

  useEffect(() => {
    if (confirmDelete === null) return;
    const timer = setTimeout(() => setConfirmDelete(null), DELETE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmDelete]);

  const labels = useMemo(() => terminalLabels(live), [live]);
  const leafBySession = useMemo(() => new Map(live.map(p => [p.sessionId, p.leafId] as const)), [live]);
  const labelFor = useCallback(
    (sessionId: string): string => labels.get(sessionId) ?? t("automation.list.closedPane"),
    [labels, t],
  );

  const resetForm = useCallback(() => {
    const store = useWorkbenchStore.getState();
    const preselect = live.find((terminal) => terminal.leafId === store.automationLeafId) ?? null;
    setForm(defaultForm(preselect, Date.now()));
    setTerminalQuery("");
    setAdvancedOpen(false);
    setError(null);
    setOnceOutcomes(null);
    setAiFix(false);
  }, [live]);

  const submit = useCallback(async () => {
    if (submitting.current || !client) return;
    if (form.trigger === "once") {
      const plan = oncePlan(form, live, Date.now());
      if ("error" in plan) {
        setError(t(plan.error));
        return;
      }
      submitting.current = true;
      setBusy(true);
      setError(null);
      try {
        const results = await Promise.allSettled(
          plan.sessionIds.map((sessionId) =>
            client.scheduleCreate({ session_id: sessionId, command: plan.command, fire_at_ms: plan.fireAtMs }),
          ),
        );
        const outcomes = new Map(onceOutcomes);
        results.forEach((result, index) => {
          const id = plan.sessionIds[index];
          outcomes.set(id, onceOutcome(labelFor(id), result));
        });
        const incomplete = [...outcomes.values()].some((item) => item.status !== "scheduled");
        setTerminalQuery("");
        setOnceOutcomes(incomplete ? outcomes : null);
        if (incomplete) {
          const { tabs, panes } = useWorkbenchStore.getState();
          const liveIds = new Set(liveTerminals(tabs, panes).map((terminal) => terminal.sessionId));
          const sessionIds = plan.sessionIds.filter((id) => outcomes.get(id)?.status === "failed" && liveIds.has(id));
          setForm((current) => ({ ...current, targetKind: "sessions", sessionIds }));
        } else {
          setForm((current) => ({ ...current, text: "" }));
          // 요청이 가는 동안 화면을 떠났으면 폼 효과가 초안을 지우지 못한다 — 여기서 지운다.
          useAutomationStore.setState({ draft: null });
        }
        const ok = results.filter((result) => result.status === "fulfilled").length;
        if (ok > 0) flashToast(t("automation.form.scheduled", { n: ok }));
        await useScheduleStore.getState().refresh(client);
      } finally {
        submitting.current = false;
        setBusy(false);
      }
      return;
    }
    const errorKey = ruleFormError(form);
    if (errorKey) {
      if (["agents", "name", "phrase", "selfStop", "maxFires", "stallLimit", "endAt", "endPast"].some(
        (key) => errorKey === `automation.error.${key}`,
      )) setAdvancedOpen(true);
      setError(t(errorKey));
      return;
    }
    if (form.textMode === "ai") {
      if (ai.status !== "ready") return;
      if (form.continuous && !ai.supportsContinuous) {
        setError(t("automation.form.continuous.unsupported"));
        return;
      }
      if (ai.config === null) {
        setError(t("automation.error.aiConnection"));
        return;
      }
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const spec = specFromForm(form);
      // 고칠 때는 이 규칙의 예약이 아직 없는 터미널만 새로 예약한다(planHandoffs가 거른다).
      const choice = spec.writer && handoffBlocked === null ? form.handoffChoice : "";
      const plan = choice && handoffController
        ? await planHandoffs(handoffController, formSources, choice, labelFor, form.editingRuleId ?? undefined)
        : null;
      const saved = form.editingRuleId
        ? await client.automationUpdate({ rule_id: form.editingRuleId, spec })
        : await client.automationCreate({ spec });
      if (plan?.length && handoffController) {
        try {
          flashToast(await armHandoffs(handoffController, plan, saved.rule_id, labelFor));
        } catch (err) {
          // The rule exists. Retry reservations from its card without recreating it.
          const message = messageOf(err);
          setActionError({ key: ruleErrorKey(saved.rule_id), message });
          flashToast(message);
        }
      } else {
        // 멈춰 둔 규칙은 고쳐도 멈춘 채로 남는다 — 저장만으로는 다시 입력하지 않는다고 알린다.
        flashToast(t(!form.editingRuleId ? "automation.form.created"
          : saved.status === "paused" ? "automation.form.savedPaused" : "automation.form.saved"));
      }
      resetForm();
      // 요청이 가는 동안 화면을 떠났으면 폼 효과가 초안을 지우지 못한다 — 여기서 지운다.
      useAutomationStore.setState({ draft: null });
      await useAutomationStore.getState().refresh(client);
    } catch (err) {
      setError(t("automation.error.request", { message: messageOf(err) }));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }, [ai, client, form, handoffBlocked, handoffController, formSources, labelFor, live, onceOutcomes, resetForm, t]);

  const run = useCallback(
    async (key: string, work: (c: AutomationPageClient) => Promise<unknown>) => {
      // 요청이 진행 중인 동안의 두 번째 누름은 무시한다(만들기·저장과 같다). "지금 보내기"가
      // 두 번 가면 입력이 두 번 들어갈 수 있고, 멈춤 뒤의 재요청은 거절로 에러로 보인다.
      if (!client || submitting.current) return;
      submitting.current = true;
      setBusy(true);
      // 같은 대상의 앞선 실패는 다시 시도하는 순간 치운다 — 같은 문구로 또 실패해도 글자가
      // 그대로여서 보조 기술이 다시 읽지 않는 일이 없게.
      setActionError((current) => (current?.key === key ? null : current));
      try {
        try {
          await work(client);
        } catch (err) {
          const message = t("automation.error.request", { message: messageOf(err) });
          setActionError({ key, message });
          flashToast(message);
        }
        await useAutomationStore.getState().refresh(client);
      } finally {
        submitting.current = false;
        setBusy(false);
      }
    },
    [client, t],
  );

  const onDelete = useCallback(
    (rule: AutomationRule) => {
      if (confirmDelete !== rule.rule_id) {
        setConfirmDelete(rule.rule_id);
        return;
      }
      setConfirmDelete(null);
      if (form.editingRuleId === rule.rule_id) resetForm();
      void run(ruleErrorKey(rule.rule_id), (c) => c.automationDelete({ rule_id: rule.rule_id }));
    },
    [confirmDelete, form.editingRuleId, resetForm, run],
  );

  const openRuleForm = useCallback(
    (rule: AutomationRule, mode: "edit" | "copy", fixConnection = false) => {
      const draft = formFromRule(rule, live, Date.now());
      setForm(mode === "copy" ? { ...draft, editingRuleId: null } : draft);
      setTerminalQuery("");
      setOnceOutcomes(null);
      setAdvancedOpen(true);
      setError(null);
      setAiFix(fixConnection);
      // "AI 연결"이면 초점은 연결 상자가 키 칸에 둔다(칸이 펼쳐진 뒤) — 제목이 그 뒤에 빼앗지 않게.
      if (!fixConnection) requestAnimationFrame(() => formHeadingRef.current?.focus());
    },
    [live],
  );

  const cancelOnce = useCallback(
    (scheduleId: string) => {
      // 규칙 요청과 같은 길 — 진행 중 다시 누르지 않고, 실패는 페이지에 남는다.
      void run(onceErrorKey(scheduleId), async (c) => {
        await c.scheduleCancel({ schedule_id: scheduleId });
        await useScheduleStore.getState().refresh(c);
      });
    },
    [run],
  );

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    if (useWorkbenchStore.getState().modal !== null) return;
    const target = event.target as HTMLElement;
    event.preventDefault();
    // 입력 칸의 Esc는 칸에서 빠져나오기만 한다 — 고치던 폼을 한 번에 잃지 않게. 한 번 더 누르면 나간다.
    if (target.matches("input, textarea, select")) {
      target.blur();
      headingRef.current?.focus();
      return;
    }
    useWorkbenchStore.getState().setPage("terminal");
  };

  const rulesById = useMemo(() => new Map(rules.map((rule) => [rule.rule_id, rule])), [rules]);
  const historyRules = useMemo(() => {
    const options = new Map(rules.map((rule) => [rule.rule_id, ruleTitle(rule.spec, t)]));
    for (const entry of history) {
      if (!options.has(entry.rule_id)) options.set(entry.rule_id, entry.name || entry.rule_id);
    }
    return options;
  }, [history, rules, t]);
  const shownHistoryRule = historyRuleId !== null && historyRules.size > 1 && historyRules.has(historyRuleId) ? historyRuleId : null;
  const shownHistory = useMemo(
    () => (shownHistoryRule === null ? history : history.filter((entry) => entry.rule_id === shownHistoryRule)),
    [history, shownHistoryRule],
  );
  const oncePending = useMemo(
    () =>
      scheduleItems
        .filter((item) => item.status === "pending" || item.status === "firing")
        .sort((a, b) => a.fire_at_ms - b.fire_at_ms),
    [scheduleItems],
  );
  const onceDone = useMemo(
    () =>
      scheduleItems
        .filter((item) => item.status !== "pending" && item.status !== "firing")
        .slice(0, ONCE_HISTORY_LIMIT),
    [scheduleItems],
  );
  const editing = form.editingRuleId !== null;
  const isOnce = form.trigger === "once";

  return (
    <main className="automation-page" aria-labelledby="automation-title" onKeyDown={onKeyDown}>
      <header className="automation-header">
        <div>
          <h1 id="automation-title" ref={headingRef} tabIndex={-1}>
            {t("automation.title")}
          </h1>
          <p>{t("automation.description")}</p>
        </div>
        <div className="automation-header-actions">
          <button
            type="button"
            className="automation-return"
            onClick={() => useWorkbenchStore.getState().setPage("terminal")}
          >
            {t("automation.return")}
            <kbd>Esc</kbd>
          </button>
        </div>
      </header>
      {unsupported ? (
        <p className="automation-notice" role="status">
          {t("automation.unsupported")}
        </p>
      ) : null}
      <div className="automation-body">
        <form
          className="automation-form"
          aria-labelledby="automation-form-title"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="automation-form-heading">
            <h2 id="automation-form-title" ref={formHeadingRef} tabIndex={-1}>{editing ? t("automation.form.edit") : t("automation.form.new")}</h2>
            <p>{t("automation.form.guide")}</p>
          </div>

          {/* AI가 쓰기를 이미 골랐으면 같은 길을 한 번 더 보이지 않는다. */}
          {!editing && !wantsAi ? (
            <div className="automation-ai-intro">
              <div>
                <strong>{t("automation.form.aiIntro.title")}</strong>
                <p>{t("automation.form.aiIntro.description")}</p>
              </div>
              <button
                type="button"
                disabled={busy && isOnce}
                onClick={() => {
                  chooseTextMode("ai");
                  if (form.trigger === "once") update({ trigger: "agent_done" });
                  requestAnimationFrame(() => document.getElementById("automation-goal")?.focus());
                }}
              >
                {t("automation.form.aiIntro.action")}
              </button>
            </div>
          ) : null}

          {/* 대상·언제는 폼이 넓으면 나란히 둔다(.automation-form-row). */}
          <div className="automation-form-row">
            <fieldset className="automation-field automation-basic-field" disabled={busy && isOnce}>
              <legend><span className="automation-section-number" aria-hidden="true">1</span>{t("automation.form.target")}</legend>
              <div className="automation-segmented">
                {(["sessions", "all"] as const).map((kind) => (
                  <label key={kind} className={form.targetKind === kind ? "selected" : undefined}>
                    <input
                      type="radio"
                      name="automation-target"
                      value={kind}
                      checked={form.targetKind === kind}
                      onChange={() => {
                        setTerminalQuery("");
                        update({ targetKind: kind });
                      }}
                    />
                    {t(`automation.form.target.${kind}`)}
                  </label>
                ))}
              </div>
              {form.targetKind === "all" ? (
                <small className="automation-hint">{t("automation.form.target.allHint")}</small>
              ) : (
                <TerminalPicker
                  live={live}
                  selected={form.sessionIds}
                  homeDir={homeDir}
                  query={terminalQuery}
                  onQueryChange={setTerminalQuery}
                  onChange={(sessionIds) => update({ sessionIds })}
                />
              )}
            </fieldset>

            <fieldset className="automation-field automation-basic-field" disabled={busy && isOnce}>
              <legend><span className="automation-section-number" aria-hidden="true">2</span>{t("automation.form.trigger")}</legend>
              <div className="automation-segmented">
                {TRIGGER_CHOICES.map((kind) => (
                  <label
                    key={kind}
                    className={form.trigger === kind ? "selected" : undefined}
                    aria-disabled={kind === "once" && editing ? true : undefined}
                  >
                    <input
                      type="radio"
                      name="automation-trigger"
                      value={kind}
                      checked={form.trigger === kind}
                      // 규칙을 예약으로 바꿀 수는 없다 — 예약은 새로 만든다.
                      disabled={kind === "once" && editing}
                      onChange={() => update({ trigger: kind })}
                    />
                    {t(`automation.form.trigger.${kind}`)}
                  </label>
                ))}
              </div>
              {form.trigger === "agent_done" ? (
                <small className="automation-hint">{t("automation.form.agentDone.hint")}</small>
              ) : null}
              {form.trigger === "every" ? (
                <DurationInput
                  id="automation-every"
                  label={t("automation.form.every.label")}
                  value={form.everyValue}
                  unit={form.everyUnit}
                  onValue={(everyValue) => update({ everyValue })}
                  onUnit={(everyUnit) => update({ everyUnit })}
                />
              ) : null}
              {form.trigger === "idle" ? (
                <>
                  <DurationInput
                    id="automation-idle"
                    label={t("automation.form.idle.label")}
                    value={form.idleValue}
                    unit={form.idleUnit}
                    onValue={(idleValue) => update({ idleValue })}
                    onUnit={(idleUnit) => update({ idleUnit })}
                  />
                  <small className="automation-hint">{t("automation.form.idle.hint")}</small>
                </>
              ) : null}
              {form.trigger === "output" ? (
                <>
                  <label className="automation-inline" htmlFor="automation-phrase">
                    {t("automation.form.output.label")}
                  </label>
                  <input
                    id="automation-phrase"
                    value={form.phrase}
                    maxLength={AUTOMATION_LIMITS.PHRASE_MAX_BYTES}
                    placeholder={t("automation.form.output.placeholder")}
                    onChange={(event) => update({ phrase: event.target.value })}
                  />
                  <small className="automation-hint">{t("automation.form.output.hint")}</small>
                </>
              ) : null}
              {isOnce ? (
                <>
                  <label className="automation-inline" htmlFor="automation-once">
                    {t("automation.form.once.label")}
                  </label>
                  <input
                    id="automation-once"
                    type="datetime-local"
                    value={form.onceAt}
                    onChange={(event) => update({ onceAt: event.target.value })}
                  />
                  <div className="automation-presets" role="group" aria-label={t("automation.form.once.label")}>
                    {ONCE_QUICK.map(([key, offset]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => update({ onceAt: toLocalInputValue(Date.now() + offset) })}
                      >
                        {t(key)}
                      </button>
                    ))}
                  </div>
                  <small className="automation-hint">{t("automation.form.once.hint")}</small>
                </>
              ) : null}
            </fieldset>
          </div>

          <fieldset className="automation-field automation-basic-field" disabled={busy && isOnce}>
            <legend><span className="automation-section-number" aria-hidden="true">3</span>{t("automation.form.textMode")}</legend>
            {isOnce ? null : (
              <div className="automation-segmented" role="radiogroup" aria-label={t("automation.form.textMode")}>
                {(["same", "steps", "ai"] as const satisfies readonly TextMode[]).map((mode) => (
                  <label key={mode} className={form.textMode === mode ? "selected" : undefined}>
                    <input
                      type="radio"
                      name="automation-text-mode"
                      value={mode}
                      checked={form.textMode === mode}
                      onChange={() => chooseTextMode(mode)}
                    />
                    {t(`automation.form.textMode.${mode}`)}
                  </label>
                ))}
              </div>
            )}
            {isOnce ? <small className="automation-hint">{t("automation.form.aiIntro.once")}</small> : null}
            {wantsAi ? (
              <>
                <label className="automation-label" htmlFor="automation-goal">
                  {t("automation.form.goal")}
                </label>
                <textarea
                  id="automation-goal"
                  rows={4}
                  value={form.goal}
                  placeholder={t("automation.form.goal.placeholder")}
                  onChange={(event) => update({ goal: event.target.value })}
                />
                <small className="automation-hint">{t("automation.form.goal.hint")}</small>
                <label className="automation-check">
                  <input
                    id="automation-continuous"
                    type="checkbox"
                    checked={form.continuous}
                    disabled={ai.status !== "ready" || (!ai.supportsContinuous && !form.continuous)}
                    onChange={(event) => update({ continuous: event.target.checked })}
                  />
                  {t("automation.form.continuous")}
                </label>
                <small className="automation-hint">
                  {t(ai.status === "ready" && !ai.supportsContinuous
                    ? "automation.form.continuous.unsupported" : "automation.form.continuous.hint")}
                </small>
                <AiConnectionPanel
                  client={client}
                  state={ai}
                  onRetry={() => setAi({ status: "idle", config: null })}
                  onConfig={(result) => setAi(readyAi(result))}
                  autoEdit={aiFix}
                  onAutoEdit={() => setAiFix(false)}
                />
              </>
            ) : !isOnce && form.textMode === "steps" ? (
              <>
                <StepsEditor steps={form.steps} onChange={(steps) => update({ steps })} />
                <small className="automation-hint">{t("automation.form.steps.hint")}</small>
              </>
            ) : (
              <>
                <label className="automation-label" htmlFor="automation-text">
                  {t("automation.form.text")}
                </label>
                <textarea
                  id="automation-text"
                  rows={3}
                  value={form.text}
                  placeholder={t("automation.form.text.placeholder")}
                  onChange={(event) => update({ text: event.target.value })}
                />
                <div className="automation-presets">
                  <button type="button" onClick={() => update({ text: "continue", submit: true })}>
                    {t("automation.form.preset.continue")}
                  </button>
                  {isOnce ? null : (
                    <button type="button" onClick={() => update({ text: "", submit: true })}>
                      {t("automation.form.preset.enter")}
                    </button>
                  )}
                </div>
              </>
            )}
            {isOnce ? (
              <small className="automation-hint">{t("schedule.command.hint")}</small>
            ) : (
              <label className="automation-check">
                <input
                  type="checkbox"
                  checked={form.submit}
                  onChange={(event) => update({ submit: event.target.checked })}
                />
                {t("automation.form.submit")}
              </label>
            )}
            <small className="automation-hint">{t("automation.form.text.hint")}</small>
          </fieldset>

          {!isOnce && handoffController ? (
            <HandoffSection
              value={form.handoffChoice}
              sources={formSources}
              reserved={editing ? Object.values(handoffRows).filter((row) =>
                row.automation_rule_id === form.editingRuleId && row.status === "armed") : []}
              blocked={handoffBlocked && t(handoffBlocked)}
              busy={busy}
              labelFor={labelFor}
              onChange={(handoffChoice) => update({ handoffChoice })}
            />
          ) : null}

          <p className="automation-safety-summary">{t("automation.form.safetySummary")}</p>
          {wantsAi && !form.continuous && form.maxFires.trim() ? (
            <p className="automation-safety-summary">{t("automation.form.aiLimitSummary", { n: form.maxFires })}</p>
          ) : null}
          {isOnce ? null : (
            <details className="automation-advanced" open={advancedOpen} onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}>
              <summary>
                <span>{t("automation.form.advanced")}</span>
                <small>{t("automation.form.advancedHint")}</small>
              </summary>
              <div className="automation-advanced-content">
            <fieldset className="automation-field">
              <legend>{t("automation.form.agents")}</legend>
              <div className="automation-segmented">
                {(["any", "anyAi", "only"] as const satisfies readonly AgentMode[]).map((mode) => (
                  <label key={mode} className={form.agentMode === mode ? "selected" : undefined}>
                    <input
                      type="radio"
                      name="automation-agents"
                      value={mode}
                      checked={form.agentMode === mode}
                      onChange={() => update({ agentMode: mode })}
                    />
                    {t(`automation.form.agents.${mode}`)}
                  </label>
                ))}
              </div>
              {form.agentMode === "only" ? (
                <div className="automation-agent-list">
                  {AUTOMATION_AGENTS.map((agent) => (
                    <label key={agent} className="automation-check">
                      <input
                        type="checkbox"
                        checked={form.agents.includes(agent)}
                        onChange={(event) =>
                          update({
                            agents: event.target.checked
                              ? [...form.agents, agent]
                              : form.agents.filter((candidate) => candidate !== agent),
                          })
                        }
                      />
                      {agentDisplayName(agent)}
                    </label>
                  ))}
                </div>
              ) : null}
              {form.agentMode !== "any" ? (
                <small className="automation-hint">{t("automation.form.agents.hint")}</small>
              ) : null}
            </fieldset>
            <fieldset className="automation-field">
              <legend>{t("automation.form.safety")}</legend>
              <label className="automation-label" htmlFor="automation-stop">
                {t("automation.form.stopPhrase")}
              </label>
              <input
                id="automation-stop"
                value={form.stopPhrase}
                maxLength={AUTOMATION_LIMITS.PHRASE_MAX_BYTES}
                placeholder={t("automation.form.stopPhrase.placeholder")}
                onChange={(event) => update({ stopPhrase: event.target.value })}
              />
              <small className="automation-hint">{t("automation.form.stopPhrase.hint")}</small>
              <label className="automation-label" htmlFor="automation-max">
                {t("automation.form.maxFires")}
              </label>
              <input
                id="automation-max"
                type="number"
                min={1}
                max={AUTOMATION_LIMITS.MAX_FIRES}
                step={1}
                disabled={wantsAi && form.continuous}
                value={wantsAi && form.continuous ? "" : form.maxFires}
                placeholder={t("automation.form.maxFires.placeholder")}
                onChange={(event) => update({ maxFires: event.target.value })}
              />
              <label className="automation-label" htmlFor="automation-stall">
                {t("automation.form.stallLimit")}
              </label>
              <input
                id="automation-stall"
                type="number"
                min={1}
                max={AUTOMATION_LIMITS.MAX_STALL_LIMIT}
                step={1}
                value={form.stallLimit}
                placeholder={t("automation.form.stallLimit.placeholder")}
                onChange={(event) => update({ stallLimit: event.target.value })}
              />
              <small className="automation-hint">{t("automation.form.stallLimit.hint")}</small>
              <label className="automation-label" htmlFor="automation-end">
                {t("automation.form.endAt")}
              </label>
              <input
                id="automation-end"
                type="datetime-local"
                value={form.endAt}
                onChange={(event) => update({ endAt: event.target.value })}
              />
              <div className="automation-presets" role="group" aria-label={t("automation.form.endAt")}>
                {END_QUICK.map(([key, offset]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => update({ endAt: toLocalInputValue(Date.now() + offset) })}
                  >
                    {t(key)}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => update({ endAt: toLocalInputValue(nextLocalHour(Date.now(), 7)) })}
                >
                  {t("automation.form.endAt.morning")}
                </button>
                {form.endAt !== "" ? (
                  <button type="button" onClick={() => update({ endAt: "" })}>
                    {t("automation.form.endAt.clear")}
                  </button>
                ) : null}
              </div>
              <small className="automation-hint">{t("automation.form.endAt.hint")}</small>
              <label className="automation-check">
                <input
                  type="checkbox"
                  checked={form.pauseOnUserInput}
                  onChange={(event) => update({ pauseOnUserInput: event.target.checked })}
                />
                {t("automation.form.pauseOnInput")}
              </label>
              {form.pauseOnUserInput ? (
                <div className="automation-resume-after">
                  <label htmlFor="automation-resume-after">{t("automation.form.resumeAfterInput")}</label>
                  <select
                    id="automation-resume-after"
                    value={form.resumeAfterInput}
                    onChange={(event) => update({ resumeAfterInput: event.target.value })}
                  >
                    {resumeChoices(form.resumeAfterInput).map((ms) => (
                      <option key={ms} value={String(ms)}>
                        {ms === 0 ? t("automation.form.resumeAfterInput.never") : formatDuration(ms, t)}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </fieldset>
            <p className="automation-always-on">{t("automation.form.alwaysOn")}</p>
            <div className="automation-field">
              <label className="automation-label" htmlFor="automation-name">
                {t("automation.form.name")}
              </label>
              <input
                id="automation-name"
                value={form.name}
                maxLength={AUTOMATION_LIMITS.NAME_MAX_BYTES}
                placeholder={t("automation.form.name.placeholder")}
                onChange={(event) => update({ name: event.target.value })}
              />
            </div>
              </div>
            </details>
          )}

          {isOnce ? <p className="automation-always-on">{t("automation.form.alwaysOn")}</p> : null}

          {onceOutcomes ? (
            <ul className="automation-once-outcomes" role="alert">
              {[...onceOutcomes].map(([id, outcome]) => (
                <li key={id}>
                  {outcome.status === "scheduled"
                    ? t("automation.once.scheduledFor", { terminal: outcome.label })
                    : t(`automation.once.${outcome.status}`, { terminal: outcome.label, message: outcome.message })}
                </li>
              ))}
            </ul>
          ) : null}
          {/* 폼 아래에 붙어 늘 보이는 만들기·저장 — 폼이 길어도 스크롤하지 않고 누른다. */}
          <div className="automation-form-actions">
            {error ? (
              <p className="automation-error" role="alert">
                {error}
              </p>
            ) : null}
            <div className="automation-form-buttons">
              {/* 고치던 규칙이나 쓰다 만 초안을 버리고 빈 폼으로 — 남아 있던 초안도 지운다. */}
              {editing || formHasDraft(form) ? (
                <button type="button" onClick={resetForm}>
                  {t("automation.form.cancel")}
                </button>
              ) : null}
              <button type="submit" className="primary"
                disabled={busy || !client || unsupported || (wantsAi && ai.status !== "ready")
                  || (onceOutcomes !== null && form.sessionIds.length === 0)}>
                {onceOutcomes ? t("automation.once.retry")
                  : editing ? t("automation.form.save") : t("automation.form.create")}
              </button>
            </div>
          </div>
        </form>

        <section className="automation-side" aria-label={t("automation.list.title")}>
          {loadError ? (
            <p className="automation-error" role="alert">
              {t("automation.loadError", { message: loadError })}{" "}
              {/* 이 화면은 2초마다 목록을 다시 읽고 재접속 뒤에도 다시 읽어 대개 저절로 회복된다
                  — 기다리지 않고 바로 다시 읽는 길. */}
              <button
                type="button"
                disabled={busy || !client || retrying}
                onClick={() => {
                  if (!client) return;
                  setRetrying(true);
                  void useAutomationStore.getState().refresh(client).finally(() => setRetrying(false));
                }}
              >
                {t("missions.error.action.retry")}
              </button>
            </p>
          ) : null}
          {retrying ? (
            // 사용자가 누른 다시 시도가 진행 중이다 — 버튼이 눌리지 않는 이유를 말한다. 오류와
            // 함께 둔다: 실패해도 목록이 직전 값으로 남아 있으면 목록 자리에는 띄울 수 없다.
            <p className="automation-hint" role="status">
              {t("automation.list.loading")}
            </p>
          ) : null}
          <div className="automation-side-heading">
            <h2>{t("automation.list.title")}</h2>
            {!listUnknown ? <span>{t("automation.list.count", { n: rules.length })}</span> : null}
          </div>
          {!loaded ? (
            // 불러오는 동안 "규칙이 없습니다"라고 하면 데몬이 늦게 일어나는 동안 규칙이 사라진
            // 것처럼 보인다. 다시 시도 중의 안내는 오류 줄 아래에 있다.
            <p className="automation-hint" role="status">
              {t("automation.list.loading")}
            </p>
          ) : listUnknown ? (
            // 불러오기가 실패해 비어 있는 때는 "규칙이 없다"고 하지 않는다 — 위 오류가 말한다.
            null
          ) : rules.length === 0 ? (
            <p className="automation-empty">{t("automation.list.empty")}</p>
          ) : (
            <ul className="automation-rules">
              {rules.map((rule) => (
                <RuleCard
                  leafBySession={leafBySession}
                  key={rule.rule_id}
                  rule={rule}
                  now={now}
                  editing={form.editingRuleId === rule.rule_id}
                  confirmingDelete={confirmDelete === rule.rule_id}
                  canResume={
                    // 끝낼 시각이 지났으면 데몬이 다시 돌리지 않는다 — 편집으로 시각을 고친다.
                    (rule.spec.end_at_ms == null || rule.spec.end_at_ms > now)
                    && (rule.status === "paused"
                      // 도는 규칙도 멈춘 터미널(직접 입력·AI가 사람을 부름)이 있으면 다시 돌린다.
                      || (rule.status === "active" && rule.targets.some((target) => target.phase === "paused"))
                      || (rule.status === "ended"
                        && (rule.spec.target.kind === "all"
                          || rule.spec.target.session_ids.some((id) => live.some((l) => l.sessionId === id)))))
                  }
                  // 끝나지도, 사람이 넘겨받아 멈추지도 않은 터미널이 하나라도 있어야 보낼 곳이 있다.
                  canFireNow={rule.targets.some((target) => target.phase !== "done" && target.phase !== "paused")}
                  busy={busy}
                  error={actionError?.key === ruleErrorKey(rule.rule_id) ? actionError.message : null}
                  labelFor={labelFor}
                  onPause={() => void run(ruleErrorKey(rule.rule_id), (c) => c.automationUpdate({ rule_id: rule.rule_id, action: "pause" }))}
                  onResume={() => void run(ruleErrorKey(rule.rule_id), (c) => c.automationUpdate({ rule_id: rule.rule_id, action: "resume" }))}
                  onQuickHandoff={handoffController && rule.status === "active" && rule.spec.writer ? () =>
                    void run(ruleErrorKey(rule.rule_id), async () => {
                      const sources = handoffSources.filter(source => rule.targets.some(target =>
                        target.session_id === source.sessionId && target.phase !== "done")
                        && (rule.spec.target.kind === "all" || !rule.spec.agents?.length || rule.spec.agents.includes(source.agent)));
                      const plan = await planHandoffs(handoffController, sources, "auto", labelFor, rule.rule_id);
                      if (!plan.length) throw new Error(t("automation.handoff.alreadyReserved"));
                      flashToast(await armHandoffs(handoffController, plan, rule.rule_id, labelFor));
                    }) : undefined}
                  onFireNow={() =>
                    void run(ruleErrorKey(rule.rule_id), async (c) => {
                      await c.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
                      flashToast(t("automation.toast.fireNow"));
                    })
                  }
                  onOpenForm={busy ? undefined : (mode) => openRuleForm(rule, mode)}
                  onFixConnection={busy ? undefined : () => openRuleForm(rule, "edit", true)}
                  onDelete={() => onDelete(rule)}
                />
              ))}
            </ul>
          )}

          <h2>{t("automation.once.title")}</h2>
          {oncePending.length === 0 ? <p className="automation-empty">{t("automation.once.empty")}</p> : null}
          {oncePending.length > 0 || onceDone.length > 0 ? (
            <ul className="automation-once">
              {[...oncePending, ...onceDone].map((item) => (
                <OnceRow
                  key={item.schedule_id}
                  item={item}
                  now={now}
                  busy={busy}
                  label={labelFor(item.session_id)}
                  onCancel={item.status === "pending" ? () => cancelOnce(item.schedule_id) : null}
                />
              ))}
              {actionError?.key.startsWith("once:") ? (
                <li className="automation-error" role="alert">
                  {actionError.message}
                </li>
              ) : null}
            </ul>
          ) : null}

          <details
            className="automation-history-disclosure"
            open={historyOpen}
            onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
          >
            <summary>{t("automation.history.title")} <span>{history.length}</span></summary>
            {historyOpen ? (
              <>
                <div className="automation-history-head">
                  <h2>{t("automation.history.title")}</h2>
                  {historyRules.size > 1 ? (
                    <select
                      aria-label={t("automation.history.filterLabel")}
                      value={shownHistoryRule ?? ""}
                      onChange={(event) => setHistoryRuleId(event.target.value === "" ? null : event.target.value)}
                    >
                      <option value="">{t("automation.history.allRules")}</option>
                      {[...historyRules].map(([id, name]) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
                <small className="automation-hint">{t("automation.history.retention")}</small>
                {shownHistory.length === 0 ? (
                  <p className="automation-empty">
                    {t(shownHistoryRule ? "automation.history.emptyFiltered" : "automation.history.empty")}
                  </p>
                ) : (
                  <ul className="automation-history">
                    {shownHistory.slice(0, HISTORY_LIMIT).map((entry, index) => (
                      <HistoryRow
                        key={`${entry.rule_id}:${entry.change}:${entry.session_id ?? "-"}:${entry.at_ms}:${index}`}
                        entry={entry}
                        rule={rulesById.get(entry.rule_id) ?? null}
                        live={entry.session_id != null && live.some((terminal) => terminal.sessionId === entry.session_id)}
                        onEditRule={busy ? undefined : (target) => openRuleForm(target, "edit")}
                        labelFor={labelFor}
                      />
                    ))}
                  </ul>
                )}
              </>
            ) : null}
          </details>
        </section>
      </div>
    </main>
  );
}

/**
 * AI 작성기 연결(데몬에 하나 — 모든 "AI가 작성" 규칙이 쓴다): 주소·모델·키를 저장하고 짧게
 * 불러 확인한다. 키는 OS 키체인에 들어가고 화면에 다시 보이지 않는다.
 */
function AiConnectionPanel(props: {
  client: AutomationPageClient | null;
  state: AiConnectionState;
  onRetry: () => void;
  onConfig: (result: AutomationAiConfigResult) => void;
  /** 멈춘 규칙 카드의 "AI 연결"로 왔다 — 저장된 연결을 읽은 뒤 고치는 칸을 펼치고 키 칸에 초점을 둔다. */
  autoEdit?: boolean;
  onAutoEdit?: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { client, state } = props;
  const config = state.status === "ready" ? state.config : null;
  const [editing, setEditing] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [dropKey, setDropKey] = useState(false);
  const [busy, setBusy] = useState<"save" | "test" | "clear" | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  /** "AI 연결" 단추가 초점을 둘 주소·키 칸. */
  const urlFieldRef = useRef<HTMLInputElement>(null);
  const keyFieldRef = useRef<HTMLInputElement>(null);
  const [models, setModels] = useState<ModelListState>({ status: "idle" });
  const [manualModel, setManualModel] = useState(false);
  /** 마지막으로 부른 (주소·키) — 같은 값으로 다시 부르지 않고, 늦게 온 옛 답은 버린다. */
  const modelsAsked = useRef<string | null>(null);
  const modelsRequest = useRef(0);
  /** 지금 목록을 불러온(부르는 중인) 주소 — 다른 서버로 바꾸면 그 목록은 버린다. */
  const modelsBase = useRef<string | null>(null);
  /**
   * 입력해 둔 키의 서버(origin): 키를 적을 때 주소 칸의 서버, 비어 있었으면 그 키를 처음
   * 보낸 서버. 저절로 불러올 때는 이 서버에만 키를 보낸다 — OpenAI 키를 적고 다른 서버
   * 프리셋을 눌렀다고 그 키가 그쪽으로 가지 않게. "모델 불러오기"를 직접 누르면 보낸다.
   * (저장된 키는 데몬이 저장한 서버에만 보낸다.)
   */
  const [keyOrigin, setKeyOrigin] = useState<string | null>(null);
  const keyBelongsElsewhere = (url: string, key: string, drop: boolean) =>
    !drop && key.trim() !== "" && keyOrigin !== null && urlOrigin(url) !== keyOrigin;
  const keyHeld = keyBelongsElsewhere(baseUrl, apiKey, dropKey);
  const showForm = state.status === "ready" && (editing || config === null);

  /** 모델 목록을 처음 상태로 — 늦게 오는 답도 버린다. */
  const resetModels = () => {
    modelsRequest.current += 1;
    modelsAsked.current = null;
    modelsBase.current = null;
    setModels({ status: "idle" });
    setManualModel(false);
  };

  /** 주소 전체가 목록의 범위다: 같은 서버의 다른 경로도 별도 API일 수 있다. */
  const changeBaseUrl = (url: string) => {
    setBaseUrl(url);
    if (modelsBase.current !== null && modelsBase.current !== url.trim()) resetModels();
  };

  /**
   * 입력을 마칠 때 저절로 불러 본다 — 키가 아직 없으면(로컬 서버도, 저장된 키도 아니면)
   * 401만 보일 테니 키를 넣을 때까지 기다린다.
   */
  const autoLoadModels = (url: string, key: string, drop: boolean) => {
    const keyless = drop || isLoopbackUrl(url);
    const typed = !drop && key.trim() !== "";
    if (!typed && !keyless && !config?.has_key) return;
    if (keyBelongsElsewhere(url, key, drop)) return;
    void loadModels(url, key, drop);
  };

  /** 이 주소(와 키)에서 고를 수 있는 모델을 불러온다. 저장하지 않는다. */
  const loadModels = async (url: string, key: string, drop: boolean, force = false) => {
    const baseUrl = url.trim();
    if (!client || !/^https?:\/\/\S+$/i.test(baseUrl)) return;
    // 키를 비우면 같은 서버에 저장된 키를 쓴다(데몬이 정한다). 지우기를 고르면 키 없이.
    const apiKey = drop ? "" : key.trim() !== "" ? key.trim() : null;
    const asked = JSON.stringify([baseUrl, apiKey]);
    if (!force && modelsAsked.current === asked) return;
    const request = ++modelsRequest.current;
    modelsAsked.current = asked;
    modelsBase.current = baseUrl;
    // 입력한 키를 이 서버로 보냈다 — 이제 이 서버의 키다.
    if (apiKey) setKeyOrigin(urlOrigin(baseUrl));
    setModels({ status: "loading" });
    try {
      const result = await client.automationAiModels({ base_url: baseUrl, api_key: apiKey });
      if (modelsRequest.current !== request) return;
      if (result.ok && result.models.length > 0) {
        setModels({ status: "ok", list: result.models });
        setManualModel(false);
        setModel((current) => (current.trim() === "" && result.models.length === 1 ? result.models[0] : current));
      } else {
        setModels({ status: "fail", message: resultFailureText(result.message, t) });
      }
    } catch (err) {
      if (modelsRequest.current !== request) return;
      setModels({ status: "fail", message: messageOf(err) });
    }
  };

  useEffect(() => {
    if (!confirmClear) return;
    const timer = setTimeout(() => setConfirmClear(false), DELETE_CONFIRM_MS);
    return () => clearTimeout(timer);
  }, [confirmClear]);

  const startEdit = () => {
    setBaseUrl(config?.base_url ?? "");
    setModel(config?.model ?? "");
    setApiKey("");
    setDropKey(false);
    setNote(null);
    setEditing(true);
    resetModels();
    setKeyOrigin(null);
    // 저장된 주소(와 키)로 바로 목록을 불러 둔다.
    if (config) void loadModels(config.base_url, "", false);
  };

  // 멈춘 규칙 카드의 "AI 연결"로 왔다: 연결을 읽은 뒤 저장된 연결을 고치는 칸으로 바로 간다 —
  // "AI가 작성"을 다시 누르고 "변경"을 찾지 않아도 키를 고칠 수 있게.
  useEffect(() => {
    if (!props.autoEdit || state.status !== "ready") return;
    if (config !== null && !editing) startEdit();
    // autoEdit·연결 상태가 바뀔 때만 본다 — 칸이 바뀐다고 다시 펼치지 않는다.
  }, [props.autoEdit, state.status]);
  // 초점은 칸이 그려진 뒤에(저장된 연결이면 펼친 다음 그린다) — 키 칸에 둔다.
  useEffect(() => {
    if (!props.autoEdit || !showForm) return;
    (config === null ? urlFieldRef : keyFieldRef).current?.focus();
    props.onAutoEdit?.();
  }, [props.autoEdit, showForm]);

  const runTest = async () => {
    if (!client) return;
    setBusy("test");
    setNote(null);
    try {
      const result = await client.automationAiTest();
      const seconds = (result.elapsed_ms / 1_000).toFixed(1);
      setNote(
        result.ok
          ? { ok: true, text: t("automation.ai.test.ok", { reply: result.message ?? "", seconds }) }
          : { ok: false, text: t("automation.ai.test.failed", { message: resultFailureText(result.message, t) }) },
      );
    } catch (err) {
      setNote({ ok: false, text: t("automation.ai.test.failed", { message: messageOf(err) }) });
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (!client || busy || keyHeld) return;
    const key = apiKey.trim();
    const params = {
      base_url: baseUrl.trim(),
      model: model.trim(),
      // 비우면 저장된 키를 그대로 둔다. 지우기를 고르면 키 없이(로컬 서버).
      api_key: dropKey ? "" : key !== "" ? key : null,
    };
    const problem = aiConnectionError(params);
    if (problem) {
      setNote({ ok: false, text: t(problem) });
      return;
    }
    if (params.api_key) setKeyOrigin(urlOrigin(params.base_url));
    setBusy("save");
    setNote(null);
    try {
      const result = await client.automationAiSet(params);
      props.onConfig(result);
      setEditing(false);
      setApiKey("");
    } catch (err) {
      setNote({ ok: false, text: keyStoreErrorText(err, "save", t) });
      setBusy(null);
      return;
    }
    // 저장한 값으로 바로 불러 본다 — 주소·키·모델이 맞는지 그 자리에서 보인다.
    await runTest();
  };

  const clear = async () => {
    if (!client || busy) return;
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    setBusy("clear");
    setNote(null);
    try {
      props.onConfig(await client.automationAiClear());
      setEditing(false);
    } catch (err) {
      setNote({ ok: false, text: keyStoreErrorText(err, "clear", t) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="automation-ai"
      role="group"
      aria-label={t("automation.ai.title")}
      // 연결 상자는 규칙 폼 안에 있다 — 입력 칸의 Enter가 규칙을 만들지 않고 연결을 저장하게.
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        if (!(event.target as HTMLElement).matches("input")) return;
        event.preventDefault();
        void save();
      }}
    >
      <div className="automation-ai-head">
        <strong>{t("automation.ai.title")}</strong>
        {state.status === "ready" && config !== null && !showForm ? (
          <span className="automation-ai-summary">
            {t("automation.ai.summary", {
              model: config.model,
              host: aiHost(config.base_url),
              key: t(config.has_key ? "automation.ai.keySaved" : "automation.ai.keyNone"),
            })}
          </span>
        ) : null}
      </div>
      {state.status === "loading" || state.status === "idle" ? (
        <small className="automation-hint">{t("automation.ai.loading")}</small>
      ) : null}
      {state.status === "unsupported" ? (
        <p className="automation-error" role="alert">
          {t("automation.ai.unsupported")}
        </p>
      ) : null}
      {state.status === "error" ? (
        <p className="automation-error" role="alert">
          {t("automation.error.request", { message: state.error })}{" "}
          <button type="button" disabled={!client} onClick={props.onRetry}>{t("automation.ai.retryLoad")}</button>
        </p>
      ) : null}
      {showForm ? (
        <>
          {config === null ? <small className="automation-hint">{t("automation.ai.needed")}</small> : null}
          {/* 주소·키는 상자가 넓으면 나란히 둔다. */}
          <div className="automation-ai-fields">
            <div className="automation-ai-field">
              <label className="automation-label" htmlFor="automation-ai-url">
                {t("automation.ai.url")}
              </label>
              <input
                id="automation-ai-url"
                ref={urlFieldRef}
                value={baseUrl}
                maxLength={AUTOMATION_LIMITS.AI_URL_MAX_BYTES}
                placeholder={t("automation.ai.url.placeholder")}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => changeBaseUrl(event.target.value)}
                onBlur={() => autoLoadModels(baseUrl, apiKey, dropKey)}
              />
              <div className="automation-presets" role="group" aria-label={t("automation.ai.url")}>
                {AI_URL_PRESETS.map(([label, url]) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => {
                      changeBaseUrl(url);
                      autoLoadModels(url, apiKey, dropKey);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="automation-ai-field">
              <label className="automation-label" htmlFor="automation-ai-key">
                {t("automation.ai.key")}
              </label>
              <input
                id="automation-ai-key"
                ref={keyFieldRef}
                type="password"
                value={apiKey}
                maxLength={AUTOMATION_LIMITS.AI_KEY_MAX_BYTES}
                placeholder={t(config?.has_key ? "automation.ai.key.keep" : "automation.ai.key.placeholder")}
                disabled={dropKey}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setApiKey(event.target.value);
                  if (modelsAsked.current !== null) resetModels();
                  // 키를 적는 지금 주소 칸의 서버 몫이다(주소가 아직 없으면 처음 보내는 서버 몫).
                  setKeyOrigin(urlOrigin(baseUrl));
                }}
                onBlur={() => autoLoadModels(baseUrl, apiKey, dropKey)}
              />
              {config?.has_key && !dropKey && apiKey.trim() === "" && originChanged(config.base_url, baseUrl) ? (
                <small className="automation-hint">{t("automation.ai.key.moved")}</small>
              ) : null}
              {config?.has_key ? (
                <label className="automation-check">
                  <input
                    type="checkbox"
                    checked={dropKey}
                    onChange={(event) => {
                      setDropKey(event.target.checked);
                      autoLoadModels(baseUrl, apiKey, event.target.checked);
                    }}
                  />
                  {t("automation.ai.key.drop")}
                </label>
              ) : null}
            </div>
          </div>
          <div className="automation-ai-model-head">
            <label className="automation-label" htmlFor="automation-ai-model">
              {t("automation.ai.model")}
            </label>
            {models.status === "ok" ? (
              <small className="automation-hint">{t("automation.ai.models.count", { count: models.list.length })}</small>
            ) : null}
            <button
              type="button"
              disabled={!client || models.status === "loading" || !/^https?:\/\/\S+$/i.test(baseUrl.trim())}
              onClick={() => void loadModels(baseUrl, apiKey, dropKey, true)}
            >
              {models.status === "loading" ? t("automation.ai.models.loading") : t("automation.ai.models.load")}
            </button>
          </div>
          {models.status === "ok" && !manualModel ? (
            <select
              id="automation-ai-model"
              value={model.trim() === "" ? "" : model}
              onChange={(event) => {
                if (event.target.value === MANUAL_MODEL) {
                  setManualModel(true);
                  return;
                }
                setModel(event.target.value);
              }}
            >
              <option value="" disabled>
                {t("automation.ai.models.choose")}
              </option>
              {model.trim() !== "" && !models.list.includes(model) ? (
                <option value={model}>{t("automation.ai.models.notListed", { model })}</option>
              ) : null}
              {models.list.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
              <option value={MANUAL_MODEL}>{t("automation.ai.models.manual")}</option>
            </select>
          ) : (
            <input
              id="automation-ai-model"
              value={model}
              maxLength={AUTOMATION_LIMITS.AI_MODEL_MAX_BYTES}
              placeholder={t("automation.ai.model.placeholder")}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setModel(event.target.value)}
            />
          )}
          {models.status === "ok" && manualModel ? (
            <button type="button" className="automation-link" onClick={() => setManualModel(false)}>
              {t("automation.ai.models.fromList")}
            </button>
          ) : null}
          {keyHeld || models.status === "idle" ? (
            <small className="automation-hint" role={keyHeld ? "status" : undefined}>
              {t(keyHeld ? "automation.ai.models.keyElsewhere" : "automation.ai.models.hint")}
            </small>
          ) : null}
          {models.status === "fail" ? (
            <small className="automation-hint automation-ai-models-fail" role="alert">
              {t("automation.ai.models.failed", { message: models.message })}
            </small>
          ) : null}
          <small className="automation-hint">{t("automation.ai.privacy")}</small>
          <div className="automation-ai-actions">
            {config !== null ? (
              <button type="button" disabled={busy !== null} onClick={() => setEditing(false)}>
                {t("automation.form.cancel")}
              </button>
            ) : null}
            <button type="button" className="primary" disabled={busy !== null || !client || keyHeld} onClick={() => void save()}>
              {busy === "save" ? t("automation.ai.saving") : t("automation.ai.save")}
            </button>
          </div>
        </>
      ) : null}
      {state.status === "ready" && config !== null && !showForm ? (
        <div className="automation-ai-actions">
          <button type="button" disabled={busy !== null || !client} onClick={() => void runTest()}>
            {busy === "test" ? t("automation.ai.testing") : t("automation.ai.test")}
          </button>
          <button type="button" disabled={busy !== null} onClick={startEdit}>
            {t("automation.ai.edit")}
          </button>
          <button
            type="button"
            className={confirmClear ? "danger" : undefined}
            disabled={busy !== null || !client}
            onClick={() => void clear()}
          >
            {confirmClear ? t("automation.ai.clearConfirm") : t("automation.ai.clear")}
          </button>
        </div>
      ) : null}
      {busy === "test" && showForm ? <small className="automation-hint">{t("automation.ai.testing")}</small> : null}
      {note ? (
        <p className={note.ok ? "automation-ai-note ok" : "automation-ai-note fail"} role={note.ok ? "status" : "alert"}>
          {note.text}
        </p>
      ) : null}
    </div>
  );
}

function DurationInput(props: {
  id: string;
  label: string;
  value: string;
  unit: DurationUnit;
  onValue: (value: string) => void;
  onUnit: (unit: DurationUnit) => void;
}): JSX.Element {
  const { t } = useI18n();
  return (
    <div className="automation-duration">
      <label htmlFor={props.id}>{props.label}</label>
      <input
        id={props.id}
        type="number"
        min={1}
        step="any"
        inputMode="decimal"
        value={props.value}
        onChange={(event) => props.onValue(event.target.value)}
      />
      <select
        aria-label={t("automation.form.unit")}
        value={props.unit}
        onChange={(event) => props.onUnit(event.target.value as DurationUnit)}
      >
        <option value="s">{t("automation.form.unit.s")}</option>
        <option value="m">{t("automation.form.unit.m")}</option>
        <option value="h">{t("automation.form.unit.h")}</option>
      </select>
    </div>
  );
}

function TerminalPicker(props: {
  live: readonly LiveTerminal[];
  selected: readonly string[];
  homeDir: string | null;
  query: string;
  onQueryChange: (query: string) => void;
  onChange: (sessionIds: string[]) => void;
}): JSX.Element {
  const { t } = useI18n();
  const searchRef = useRef<HTMLInputElement>(null);
  const query = props.query.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!query) return props.live;
    const terms = query.split(/\s+/);
    return props.live.filter(item => {
      const agent = item.agent ? agentDisplayName(item.agent) : "";
      const path = item.cwd ? abbreviateHome(item.cwd, props.homeDir) : "";
      const text = [item.tabName, item.title, item.agent, agent, item.cwd, path].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [query, props.live, props.homeDir]);
  const groups = useMemo(() => groupByTab(visible), [visible]);
  const selected = useMemo(() => new Set(props.selected), [props.selected]);
  const hiddenSelected = useMemo(() => {
    if (!query) return 0;
    const hidden = new Set(selected);
    for (const item of visible) hidden.delete(item.sessionId);
    return hidden.size;
  }, [query, selected, visible]);
  if (props.live.length === 0) {
    return <p className="automation-empty">{t("automation.form.target.none")}</p>;
  }
  const toggle = (sessionId: string, on: boolean) => {
    const rest = props.selected.filter((id) => id !== sessionId);
    props.onChange(on ? [...rest, sessionId] : rest);
  };
  return (
    <>
      {(props.live.length > 1 || props.query !== "") && (
        <div className="automation-picker-search">
          <input
            type="search"
            ref={searchRef}
            value={props.query}
            aria-label={t("automation.form.target.search")}
            placeholder={t("automation.form.target.search")}
            onChange={event => props.onQueryChange(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") event.preventDefault();
              if (event.key === "Escape" && props.query !== "") {
                event.preventDefault();
                event.stopPropagation();
                props.onQueryChange("");
              }
            }}
          />
          {props.query !== "" && (
            <button type="button" onClick={() => {
              props.onQueryChange("");
              searchRef.current?.focus();
            }}>{t("automation.form.target.clearSearch")}</button>
          )}
        </div>
      )}
      {query && (
        <small className="automation-hint" role="status">
          {t("automation.form.target.searchCount", { matches: visible.length, selected: selected.size })}
          {hiddenSelected > 0 && " · " + t("automation.form.target.hiddenSelected", { n: hiddenSelected })}
        </small>
      )}
      {groups.length > 0 && (
        <div className="automation-picker">
          {groups.map((group) => (
            <div key={group.tabId} className="automation-picker-group">
              <div className="automation-picker-head">
                <span className="automation-picker-tab">{group.tabName}</span>
                {group.items.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      const ids = group.items.map((item) => item.sessionId);
                      props.onChange([...new Set([...props.selected, ...ids])]);
                    }}
                  >
                    {t(query ? "automation.form.target.selectMatches" : "automation.form.target.selectTab")}
                  </button>
                )}
              </div>
              {group.items.map((item) => (
                <label key={item.leafId} className="automation-picker-item">
                  <input
                    type="checkbox"
                    checked={selected.has(item.sessionId)}
                    onChange={(event) => toggle(item.sessionId, event.target.checked)}
                  />
                  <span className="automation-picker-title">{item.title}</span>
                  {item.agent && <span className="automation-picker-agent">{agentDisplayName(item.agent)}</span>}
                  {item.cwd && (
                    <span className="automation-picker-cwd" title={item.cwd}>
                      {abbreviateHome(item.cwd, props.homeDir)}
                    </span>
                  )}
                </label>
              ))}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** 예약·미리보기에 보이는 이어받는 AI 이름(Z.ai는 Claude Code로 돈다). */
function handoffName(provider: string): string {
  return provider === "zai" ? "Claude Code · Z.ai" : agentDisplayName(provider);
}

/**
 * 4. 한도 전환 — 규칙의 AI 터미널이 한도에 걸리면 다른 CLI가 목표와 최근 기록을 받아 한 번 이어간다.
 * 고르는 것은 이 규칙의 예약이고, 모델·추론 강도는 모든 전환이 같이 쓰는 기본값이다.
 */
function HandoffSection({ value, sources, reserved, blocked, busy, labelFor, onChange }: {
  value: AutomationFormState["handoffChoice"];
  sources: HandoffSource[];
  /** 고치는 규칙에 이미 걸린 예약. */
  reserved: readonly HandoffRule[];
  /** 고를 수 없는 까닭(AI가 쓰지 않는 규칙·멈춘 규칙). */
  blocked: string | null;
  busy: boolean;
  labelFor: (sessionId: string) => string;
  onChange: (choice: AutomationFormState["handoffChoice"]) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [choices, setChoices] = useState<HandoffCandidate[] | null>(null);
  const [opened, setOpened] = useState(Boolean(value));
  const switchAt = usePreferences(s => s.handoffSwitchPercent);
  const setSwitchAt = usePreferences(s => s.setHandoffSwitchPercent);
  // The list is a preview. Saving rechecks availability before creating the rule.
  useEffect(() => {
    if (!opened) return;
    let active = true;
    handoffCandidates(null).then(rows => { if (active) setChoices(rows); })
      .catch(() => { if (active) setChoices(null); });
    return () => { active = false; };
  }, [opened]);
  const preview = new Set<string>();
  if (value && choices) {
    for (const source of sources) {
      const target = chooseHandoff(choices, source, value);
      preview.add(`${agentDisplayName(source.agent)} → ${target ? handoffName(target.provider) : t("automation.handoff.noneAvailable")}`);
    }
  }
  return (
    <fieldset className="automation-field automation-basic-field">
      <legend><span className="automation-section-number" aria-hidden="true">4</span>{t("automation.handoff.onLimit")}</legend>
      <small className="automation-hint">{t("automation.handoff.help")}</small>
      <label className="automation-label" htmlFor="automation-handoff">{t("automation.handoff.target")}</label>
      <select id="automation-handoff" value={value} disabled={busy || blocked !== null} onFocus={() => setOpened(true)}
        onChange={event => { setOpened(true); onChange(event.target.value as AutomationFormState["handoffChoice"]); }}>
        <option value="">{t("automation.handoff.off")}</option>
        <option value="auto">{t("automation.handoff.auto")}</option>
        {AUTOMATION_AGENTS.filter(agent => agent === value || !choices || choices.some(c => c.kind === agent))
          .map(agent => <option key={agent} value={agent}>{agentDisplayName(agent)}</option>)}
      </select>
      {blocked ? <small className="automation-hint">{blocked}</small>
        : value ? <small className="automation-hint" role="status">
          {sources.length ? [t("automation.handoff.scope"), ...preview].join(" · ") : t("automation.handoff.noSources")}
        </small> : null}
      {reserved.length ? <small className="automation-hint">
        {t("automation.handoff.current", {
          list: reserved.map(row => `${labelFor(row.source_id)} → ${handoffName(row.provider)}`).join(", "),
        })}
      </small> : null}
      <label className="automation-label" htmlFor="automation-handoff-percent">{t("automation.handoff.switchAt")}</label>
      <input id="automation-handoff-percent" type="number" min={0} max={100} step={1} value={switchAt}
        onChange={event => setSwitchAt(Number(event.target.value))} />
      <small className="automation-hint">{t("automation.handoff.switchAtHint")}</small>
      <HandoffModelSettings />
    </fieldset>
  );
}

function RuleCard(props: {
  leafBySession: ReadonlyMap<string, string>;
  rule: AutomationRule;
  now: number;
  editing: boolean;
  confirmingDelete: boolean;
  canResume: boolean;
  canFireNow: boolean;
  /** 요청이 진행 중이다 — 멈춤·다시·지금 보내기·삭제는 다시 눌리지 않는다. */
  busy: boolean;
  /** 이 규칙의 마지막 요청이 실패한 까닭 — 누른 버튼 바로 아래에 보인다(보조 기술은 alert로 읽는다). */
  error: string | null;
  labelFor: (sessionId: string) => string;
  onPause: () => void;
  onResume: () => void;
  onFireNow: () => void;
  onQuickHandoff?: () => void;
  onOpenForm?: (mode: "edit" | "copy") => void;
  /** AI가 키·요청을 받지 않아 멈춘 규칙 — 연결을 고치는 칸으로 바로 간다. */
  onFixConnection?: () => void;
  onDelete: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { rule } = props;
  const spec = rule.spec;
  const target =
    spec.target.kind === "all"
      ? t("automation.list.targetsAll")
      : spec.target.session_ids.length === 1
        ? props.labelFor(spec.target.session_ids[0])
        : t("automation.list.targetsCount", { n: spec.target.session_ids.length });
  const agents =
    spec.agents == null
      ? null
      : spec.agents.length === 0
        ? t("automation.list.agentsAnyAi")
        : t("automation.list.agentsOnly", { names: spec.agents.map((agent) => agentDisplayName(agent)).join(", ") });
  const fullText = outgoingFullText(spec);
  const submitMark = spec.submit && (spec.text !== "" || spec.steps != null || spec.writer != null) ? " ⏎" : null;
  const meta = [
    triggerSummary(spec.trigger, t),
    target,
    agents,
    spec.stop_phrase ? t("automation.list.stopPhrase", { phrase: spec.stop_phrase }) : null,
    spec.writer?.continuous ? t("automation.form.continuous") : null,
    !spec.writer?.continuous && spec.max_fires != null ? t("automation.list.maxFires", { n: spec.max_fires }) : null,
    spec.stall_limit != null ? t("automation.list.stallLimit", { n: spec.stall_limit }) : null,
    spec.end_at_ms != null ? t("automation.list.endAt", { time: endTimeText(spec.end_at_ms, props.now) }) : null,
  ].filter((part): part is string => part !== null);
  // AI API가 키·요청을 받지 않아 멈춘 터미널 — 연결을 고치면(저장하면) 저절로 다시 돈다. 끝난 규칙은
  // 연결을 고쳐도 다시 돌지 않으므로(편집으로 다시 만들어야 한다) 단추를 내지 않는다.
  const aiConnectionBlocked = rule.status !== "ended" && rule.targets.some(
    (state) => aiConnectionPauseReason(state) !== null,
  );
  return (
    <li className={`automation-rule status-${rule.status}${props.editing ? " editing" : ""}`}>
      <div className="automation-rule-head">
        <span className={`automation-status status-${rule.status}`}>{t(`automation.status.${rule.status}`)}</span>
        <strong className="automation-rule-title" title={ruleTitle(spec, t)}>
          {ruleTitle(spec, t)}
        </strong>
        <div className="automation-rule-actions">
          {props.onQuickHandoff && <button type="button" disabled={props.busy} onClick={props.onQuickHandoff}>
            {t("automation.handoff.quick")}
          </button>}
          {aiConnectionBlocked && props.onFixConnection ? (
            <button type="button" title={t("automation.list.fixConnectionHint")} onClick={props.onFixConnection}>
              {t("automation.list.fixConnection")}
            </button>
          ) : null}
          {rule.status === "active" ? (
            <button
              type="button"
              disabled={props.busy || !props.canFireNow}
              title={t("automation.list.fireNowHint")}
              onClick={props.onFireNow}
            >
              {t("automation.list.fireNow")}
            </button>
          ) : null}
          {rule.status === "active" && props.canResume ? (
            <button type="button" title={t("automation.list.resumePausedHint")} disabled={props.busy} onClick={props.onResume}>
              {t("automation.list.resume")}
            </button>
          ) : null}
          {rule.status === "active" ? (
            <button type="button" disabled={props.busy} onClick={props.onPause}>
              {t("automation.list.pause")}
            </button>
          ) : props.canResume ? (
            <button type="button" disabled={props.busy} onClick={props.onResume}>
              {t("automation.list.resume")}
            </button>
          ) : null}
          <button type="button" onClick={() => props.onOpenForm?.("edit")} disabled={!props.onOpenForm}>
            {t("automation.list.edit")}
          </button>
          <button type="button" onClick={() => props.onOpenForm?.("copy")} disabled={!props.onOpenForm}>
            {t("automation.list.copy")}
          </button>
          <button
            type="button"
            className={props.confirmingDelete ? "danger" : undefined}
            disabled={props.busy}
            onClick={props.onDelete}
          >
            {props.confirmingDelete ? t("automation.list.deleteConfirm") : t("automation.list.delete")}
          </button>
        </div>
      </div>
      {props.error ? (
        <p className="automation-error" role="alert">
          {props.error}
        </p>
      ) : null}
      <div className="automation-rule-meta">
        {meta.join(" · ")}
        {/* 가려진 내용이 있으면 펼쳐 전체를 본다(마우스를 올려도 된다). summary는 키보드·터치·
            보조 기술이 연다 — 편집을 열지 않으니 폼에 있는 초안은 그대로다. */}
        {fullText ? (
          <details className="automation-rule-text automation-rule-full">
            <summary>
              <code title={fullText}>{outgoingPreview(spec, t)}</code>
              {submitMark}
            </summary>
            <code>{fullText}</code>
          </details>
        ) : (
          <span className="automation-rule-text">
            <code>{outgoingPreview(spec, t)}</code>
            {submitMark}
          </span>
        )}
      </div>
      {rule.status === "ended" ? (
        <div className="automation-rule-ended">{automationReasonText(rule.ended_reason, t) ?? ""}</div>
      ) : rule.targets.length === 0 ? (
        <div className="automation-empty">{t("automation.list.noTargets")}</div>
      ) : (
        <ul className="automation-targets">
          {rule.targets.map((state) => (
            <TargetRow
              key={state.session_id}
              state={state}
              now={props.now}
              paused={rule.status === "paused"}
              leafId={props.leafBySession.get(state.session_id)}
              handoffRuleId={spec.writer && rule.status === "active" && state.phase !== "done" ? rule.rule_id : undefined}
              steps={spec.steps?.length ?? null}
              label={props.labelFor(state.session_id)}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/** 차례대로 보낼 단계 목록: 번호·고치기·순서 바꾸기·빼기·더하기. */
function StepsEditor(props: { steps: readonly string[]; onChange: (steps: string[]) => void }): JSX.Element {
  const { t } = useI18n();
  const { steps, onChange } = props;
  const set = (index: number, value: string) => onChange(steps.map((step, i) => (i === index ? value : step)));
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= steps.length) return;
    const next = [...steps];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };
  const remove = (index: number) => onChange(steps.length > 1 ? steps.filter((_, i) => i !== index) : [""]);
  return (
    <div className="automation-steps">
      <ol aria-label={t("automation.form.steps")}>
        {steps.map((step, index) => (
          <li key={index} className="automation-step">
            <span className="automation-step-number" aria-hidden="true">
              {index + 1}
            </span>
            <textarea
              rows={2}
              value={step}
              aria-label={t("automation.form.step", { n: index + 1 })}
              placeholder={index === 0 ? t("automation.form.step.placeholder") : undefined}
              onChange={(event) => set(index, event.target.value)}
            />
            <span className="automation-step-actions">
              <button
                type="button"
                aria-label={t("automation.form.step.up", { n: index + 1 })}
                title={t("automation.form.step.up", { n: index + 1 })}
                disabled={index === 0}
                onClick={() => move(index, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={t("automation.form.step.down", { n: index + 1 })}
                title={t("automation.form.step.down", { n: index + 1 })}
                disabled={index === steps.length - 1}
                onClick={() => move(index, 1)}
              >
                ↓
              </button>
              <button
                type="button"
                aria-label={t("automation.form.step.remove", { n: index + 1 })}
                title={t("automation.form.step.remove", { n: index + 1 })}
                onClick={() => remove(index)}
              >
                ×
              </button>
            </span>
          </li>
        ))}
      </ol>
      <div className="automation-presets">
        <button
          type="button"
          disabled={steps.length >= AUTOMATION_LIMITS.MAX_STEPS}
          onClick={() => onChange([...steps, ""])}
        >
          {t("automation.form.step.add")}
        </button>
      </div>
    </div>
  );
}

function TargetRow(props: {
  leafId?: string;
  handoffRuleId?: string;
  state: AutomationTargetState;
  now: number;
  paused: boolean;
  /** 차례대로 보내는 규칙이면 단계 수. */
  steps: number | null;
  label: string;
}): JSX.Element {
  const { t } = useI18n();
  const { state } = props;
  const pane = useWorkbenchStore(s => props.handoffRuleId && props.leafId ? s.panes[props.leafId] : undefined);
  const reservation = useHandoffRules(s => s.rules[state.session_id]);
  const source = pane?.phase === "live" && pane.sessionId === state.session_id ? handoffSource(pane) : null;
  const reason = automationReasonText(state.reason_code, t);
  const attention = state.phase === "held" && holdNeedsAttention(state.reason_code);
  // 규칙을 멈춰 두면 대상 단계는 그대로지만 보내지 않는다 — 다음 차례를 보이지 않는다.
  const next =
    props.paused || state.next_fire_at_ms == null
      ? null
      : state.phase === "watching"
        ? t("automation.list.next", { time: formatDuration(Math.max(0, state.next_fire_at_ms - props.now), t) })
        : state.phase === "paused" && state.reason_code === "user-input"
          ? t("automation.list.resumeIn", { time: formatDuration(Math.max(0, state.next_fire_at_ms - props.now), t) })
          : null;
  const last =
    state.last_fired_at_ms != null
      ? t("automation.list.last", { time: new Date(state.last_fired_at_ms).toLocaleTimeString() })
      : null;
  return (
    <li className={`automation-target phase-${state.phase}${attention ? " attention" : ""}`}>
      <button type="button" className="automation-target-name" onClick={() => revealSession(state.session_id)}>
        {props.label}
      </button>
      <span className={`automation-phase phase-${state.phase}${attention ? " attention" : ""}`}>
        {t(`automation.phase.${state.phase}`)}
        {reason ? ` · ${reason}` : ""}
      </span>
      {state.detail ? (
        <span className="automation-target-detail" title={state.detail}>
          {state.detail}
        </span>
      ) : null}
      <span className="automation-target-fires">
        {props.steps != null
          ? t("automation.list.stepProgress", { done: Math.min(state.fires, props.steps), total: props.steps })
          : t("automation.list.fires", { n: state.fires })}
      </span>
      {next ? <span className="automation-target-when">{next}</span> : null}
      {last ? <span className="automation-target-when">{last}</span> : null}
      {source && props.handoffRuleId && <button type="button" onClick={() =>
        useWorkbenchStore.getState().openModal({ kind: "handoff", source, automationRuleId: props.handoffRuleId })}>
        {reservation ? t("automation.handoff.reserved", { name: handoffName(reservation.provider) }) : t("automation.handoff.choose")}
      </button>}
    </li>
  );
}

function OnceRow(props: {
  item: ScheduledCommand;
  now: number;
  /** 요청이 진행 중이다 — 취소는 다시 눌리지 않는다. */
  busy: boolean;
  label: string;
  onCancel: (() => void) | null;
}): JSX.Element {
  const { t } = useI18n();
  const { item } = props;
  const pending = item.status === "pending" || item.status === "firing";
  return (
    <li className={`automation-once-row status-${item.status}`}>
      <span className="automation-once-status">{t(scheduleStatusKey(item.status))}</span>
      <code className="automation-once-command" title={item.command}>
        {item.command}
      </code>
      <span className="automation-once-target">{props.label}</span>
      <span className="automation-once-when">
        {pending
          ? countdownText(item.fire_at_ms, props.now, t)
          : item.status === "fired" && item.fired_at_ms != null
            ? new Date(item.fired_at_ms).toLocaleTimeString()
            : (scheduleReasonText(item.reason_code, t) ?? "")}
      </span>
      {props.onCancel ? (
        <button type="button" disabled={props.busy} onClick={props.onCancel}>
          {t("schedule.list.cancel")}
        </button>
      ) : null}
    </li>
  );
}

function HistoryRow(props: {
  entry: AutomationChangedPayload;
  rule: AutomationRule | null;
  /** 입력이 들어간 터미널이 아직 열려 있는가 — 그러면 이름을 눌러 그곳으로 간다. */
  live: boolean;
  /** 이 기록의 규칙을 편집 폼으로 연다 — 요청이 진행 중이면 없다(이름은 눌리지 않는다). */
  onEditRule?: (rule: AutomationRule) => void;
  labelFor: (sessionId: string) => string;
}): JSX.Element {
  const { t } = useI18n();
  const { entry } = props;
  const reason = automationReasonText(entry.reason_code, t);
  const name = entry.name ?? (props.rule ? ruleTitle(props.rule.spec, t) : t("automation.title"));
  const sessionId = entry.session_id ?? null;
  // 보낸(보내려던) 텍스트 — 차례대로 보내기에서는 어느 단계였는지가 여기 보인다.
  const text = entry.text != null && entry.text !== "" ? entry.text : null;
  return (
    <li className={`automation-history-row change-${entry.change}`}>
      <span className="automation-history-time">{new Date(entry.at_ms).toLocaleString()}</span>
      <span className="automation-history-change">{t(changeKey(entry.change))}</span>
      {props.rule ? (
        // 이 입력을 만든 규칙을 목록에서 찾지 않고 바로 고친다(규칙 카드의 "편집"과 같다).
        // 요청이 진행 중인 동안은 글자로 바꾸지 않고 눌리지 않게만 한다 — 깜빡이지 않게.
        <button
          type="button"
          className="automation-target-name automation-history-rule"
          title={t("automation.form.edit")}
          disabled={!props.onEditRule}
          onClick={() => props.onEditRule?.(props.rule as AutomationRule)}
        >
          {name}
        </button>
      ) : (
        <span className="automation-history-rule" title={name}>
          {name}
        </span>
      )}
      {text ? (
        <details className="automation-history-text">
          <summary>{t("automation.history.showText")}</summary>
          <code>{text}</code>
        </details>
      ) : null}
      {sessionId ? (
        // 결과는 그 터미널에 있다 — 규칙 카드의 대상 행처럼 이름을 눌러 바로 가게 한다.
        // 닫힌 터미널은 갈 곳이 없으니 눌리지 않는 글자로 남긴다.
        props.live ? (
          <button
            type="button"
            className="automation-target-name"
            title={t("search.journal.goto")}
            onClick={() => revealSession(sessionId)}
          >
            {props.labelFor(sessionId)}
          </button>
        ) : (
          <span className="automation-history-target">{props.labelFor(sessionId)}</span>
        )
      ) : null}
      {reason ? <span className="automation-history-reason">{reason}</span> : null}
      {entry.detail ? (
        <span className="automation-history-detail" title={entry.detail}>
          {entry.detail}
        </span>
      ) : null}
    </li>
  );
}

/** 주소의 서버(scheme·host·port). 주소가 아니면 null. */
function urlOrigin(raw: string): string | null {
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
}

/** 저장된 주소와 고친 주소의 서버(scheme·host·port)가 다른가 — 데몬은 그때 저장된 키를 지운다. */
function originChanged(saved: string, edited: string): boolean {
  const next = urlOrigin(edited);
  return next !== null && next !== urlOrigin(saved);
}
