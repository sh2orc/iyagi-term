import type { AutomationRuleSnapshot } from "../daemon/client";
import { loadedProjectId } from "../../store/workspaceStorage";
import { auditText } from "./auditMask";
import { defaultForm, TRIGGER_CHOICES, type AutomationFormState } from "./automationForm";

const KEY = "iyagi.automation.review-reload.v1";
// 전환 직전에는 저장소의 선택이 이미 바뀌었으므로 이 창이 읽었던 프로젝트에 저장한다.
function reloadKey() {
  const id = loadedProjectId();
  return id === "default" ? KEY : `${KEY}.${id}`;
}
const MAX_LENGTH = 128 * 1024;
const MAX_AGE = 5 * 60_000;
const revision = (value: unknown): value is string => typeof value === "string" && /^\d{1,39}$/.test(value);

interface Pending {
  rule: string;
  session: string;
  version: string;
  request?: string;
  approving?: boolean;
}

interface Reload {
  at: number;
  pending: Pending[];
  draft: AutomationFormState | null;
  editRevision?: string;
}

// 기본 폼에 있는 필드만 허용한다. editBase(원래 규칙·프롬프트)는 데몬에서 다시 읽는다.
function safeForm(input: AutomationFormState | null) {
  if (!input || typeof input !== "object") return null;
  const form = defaultForm(null, 0);
  const safe = (s: unknown) => typeof s === "string" && auditText(s) !== "[redacted]";
  for (const key of Object.keys(form) as (keyof AutomationFormState)[]) {
    const value = input[key];
    if (key === "editingRuleId" && value === null) continue;
    if (key === "onceAtMs" || key === "endAtMs") {
      // 직접 입력한 시각에는 프리셋의 절대 시각이 없다.
      if (value === undefined) delete form[key];
      else if (typeof value === "number" && new Date(value).getTime() === value) form[key] = value;
      else return null;
      continue;
    }
    if (Array.isArray(form[key])) {
      if (!Array.isArray(value) || !value.every(safe)) return null;
    } else if (typeof form[key] === "boolean") {
      if (typeof value !== "boolean") return null;
    } else if (!safe(value)) return null;
    Object.assign(form, { [key]: value });
  }
  if (!TRIGGER_CHOICES.includes(form.trigger) || !["same", "steps", "ai"].includes(form.textMode) ||
      !["sessions", "all"].includes(form.targetKind) || !["only", "any", "anyAi"].includes(form.agentMode) ||
      !["s", "m", "h"].includes(form.everyUnit) || !["s", "m", "h"].includes(form.idleUnit) ||
      !["", "auto", "claude", "codex", "opencode", "kimi"].includes(form.handoffChoice)) return null;
  return form;
}

// 이탈 직전 동기적으로 저장한다. 승인 토큰·제안 원문·승인 요청은 복사하지 않는다.
export function saveReviewReload(rules: AutomationRuleSnapshot[], draft: AutomationFormState | null, loading: Reload | undefined,
  approvals: readonly { ruleId: string; sessionId: string; reviewId: string }[]) {
  try {
    const key = reloadKey();
    sessionStorage.removeItem(key);
    const pending: Pending[] = [];
    for (const rule of rules) {
      if (!revision(rule.execution_revision)) continue;
      for (const target of rule.targets) {
        // 목록이 승인 응답보다 먼저 오면 review_id는 이미 소비됐다. 그 경우에도
        // 최신 실행 버전을 하한으로 저장해 이전 승인 대기 화면으로 돌아가지 않는다.
        const approval = approvals.find(item => item.ruleId === rule.rule_id && item.sessionId === target.session_id);
        const waiting = target.review_status === "pending" && !!target.review_id;
        // 승인 응답 뒤에는 검토 ID와 요청 잠금이 모두 사라져도 PTY 전송은 아직 진행 중일 수 있다.
        const sending = target.review_status === "approved" && target.in_flight;
        if (!waiting && !approval && !sending) continue;
        pending.push({ rule: rule.rule_id, session: target.session_id, version: rule.execution_revision,
          request: target.manual_fire?.request_id,
          approving: waiting && approval?.reviewId === target.review_id ? true : undefined });
      }
    }
    // 첫 목록이 오기 전 다시 새로고침해도 기존 만료 시각과 실행 버전은 유지한다.
    const edited = draft?.editingRuleId && rules.find(rule => rule.rule_id === draft.editingRuleId);
    const editRevision = edited && JSON.stringify(edited.spec) === JSON.stringify(draft?.editBase)
      ? edited.rule_revision : undefined;
    const entry: Reload = loading
      ? { ...loading, draft: draft ? safeForm(draft) : loading.draft }
      : { at: Date.now(), pending, draft: safeForm(draft), editRevision };
    if (!entry.pending.length && !isRestorableAiDraft(entry.draft)) return true;
    let data = JSON.stringify(entry);
    const fits = data.length <= MAX_LENGTH;
    if (!fits) data = JSON.stringify({ ...entry, draft: null });
    if (data.length <= MAX_LENGTH) sessionStorage.setItem(key, data);
    return fits;
  } catch { return false; }
}

// AI 규칙의 목표나 이름은 검토 중인 다른 규칙이 없어도 복구한다.
export function isRestorableAiDraft(draft: AutomationFormState | null) {
  return draft?.textMode === "ai" && !!(draft.goal.trim() || draft.name.trim());
}

// 비밀처럼 보이는 낱말이 있어(safeForm) 저장하지 않는 AI 초안. 새로고침하면 복원할 것이 없으므로 떠나기 전에 알린다.
export function isUnsavedAiDraft(draft: AutomationFormState | null) {
  return isRestorableAiDraft(draft) && !safeForm(draft);
}

export function takeReviewReload(onReadError?: () => void): Reload | undefined {
  const key = reloadKey();
  let data: string | null;
  try {
    data = sessionStorage.getItem(key);
  } catch {
    onReadError?.();
    return;
  }
  try {
    if (!data) return;
    sessionStorage.removeItem(key);
    if (data.length > MAX_LENGTH) return;
    const entry: Reload = JSON.parse(data);
    const age = Date.now() - entry.at;
    if (!Number.isFinite(age) || age < 0 || age > MAX_AGE || !Array.isArray(entry.pending) ||
        !entry.pending.every(item => typeof item.rule === "string" &&
          typeof item.session === "string" && revision(item.version) &&
          (item.approving === undefined || item.approving === true) &&
          (item.request === undefined || typeof item.request === "string"))) return;
    const draft = safeForm(entry.draft);
    if (!entry.pending.length && !isRestorableAiDraft(draft)) return;
    return { at: entry.at, pending: entry.pending, draft, editRevision: entry.editRevision };
  } catch { return; }
}

// 승인 도중 문서가 사라졌다면 첫 조회가 승인 직전과 같을 때만 데몬에 다시 묻는다.
// 그 사이 이전 검토본을 화면에 노출하거나 승인 RPC를 재전송하지 않는다.
export function needsApprovalConfirmation(entry: Reload, rules: AutomationRuleSnapshot[]) {
  return entry.pending.some(item => {
    if (!item.approving) return false;
    const rule = rules.find(r => r.rule_id === item.rule);
    if (rule?.execution_revision !== item.version) return false;
    const target = rule.targets.find(t => t.session_id === item.session);
    return target?.review_status === "pending" && target.manual_fire?.request_id === item.request;
  });
}

// false면 목록 전체가 아직 과거 상태다. 승인·단계는 저장소에서 재구성하지 않는다.
export function restoreReviewDraft(entry: Reload, rules: AutomationRuleSnapshot[]) {
  const byId = new Map(rules.map(rule => [rule.rule_id, rule]));
  const removed = new Set<string>();
  let found = entry.pending.length === 0;
  for (const item of entry.pending) {
    const current = byId.get(item.rule);
    if (!current) continue;
    found = true;
    const version = current.execution_revision;
    if (!revision(version) || BigInt(version) < BigInt(item.version)) return false;
    if (version === item.version) {
      const target = current.targets.find(t => t.session_id === item.session);
      if (!target) {
        removed.add(item.session);
        continue;
      }
      if (item.request && target.manual_fire?.request_id !== item.request) return false;
    }
  }
  if (!found || !entry.draft) return null;
  const sessionIds = entry.draft.sessionIds.filter(id => !removed.has(id));
  // 목록은 이미 현재 상태다(false면 첫 목록이 끝없이 보류된다). 고른 터미널이 모두 사라진 초안만 버린다.
  if (removed.size && !sessionIds.length && entry.draft.targetKind === "sessions") return null;
  const form = removed.size ? { ...entry.draft, sessionIds } : entry.draft;
  if (!form.editingRuleId) return form;
  const edited = byId.get(form.editingRuleId);
  // 다른 창에서 편집한 규칙을 새 기준으로 삼아 덮어쓰지 않는다.
  return edited && entry.editRevision && edited.rule_revision === entry.editRevision
    ? { ...form, editBase: edited.spec }
    : { ...form, editingRuleId: null };
}
