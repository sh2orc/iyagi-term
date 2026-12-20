/**
 * 모델 재배정 선택기 — RunDetail과 DecisionPanel(실패 결정)이 같이 쓴다.
 *
 * - 목록: 활성 + 작업 정책이 허용한 모델 연결만. 이 할 일 종류를 지원하지 않는
 *   연결은 비활성 + 이유(툴팁). 동의는 연결당 한 번이라 버전이 달라졌다는 이유로
 *   막지 않는다(11 §3.4 — 버전이 바뀌면 설정에서 `지금 확인`을 다시 누른다).
 * - 오피스는 선택 후 별도 확정하고, 나머지 화면은 고르면 바로 요청한다. action=retry는 모델 변경과 재시도 승인을
 *   한 CAS로, action=reassign은 배정만 저장한다(시작은 예약 검사가 한다).
 * - 선택기를 연 순간의 할 일 전제(상태·배정·실행·시도 수)를 기억해 두고, 전송과
 *   재동기화 뒤 재전송 모두 그 전제가 그대로일 때만 보낸다(아니면 StaleActionError).
 * - 전송은 mutateWithResync, 오류는 MissionErrorNotice.
 */

import { useEffect, useId, useRef, useState } from "react";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { bindingSupportsTask } from "./bindingSupport";
import { getMissionClient } from "./clientAccess";
import { MissionErrorNotice, missionError, type MissionUiError } from "./errors";
import { useMissionConnectionStore } from "./missionConnection";
import { mutateWithResync } from "./mutation";
import { selectTaskActionGuard, taskActionGuardHolds, type TaskActionGuard } from "./selectors";
import { syncMissionFromHint, useMissionStore } from "./store";
import { runtimeNames } from "./labels";
import { newRequestId } from "./viewUtils";

export type ReassignAction = "retry" | "reassign";

type CatalogState =
  | { status: "loading" }
  | { status: "failed"; cause: unknown }
  | { status: "ready"; bindings: Binding[] };

export interface ModelReassignPickerProps {
  office?: boolean;
  id?: string;
  mission: Mission;
  task: Task;
  action: ReassignAction;
  taskControl?: { busy: boolean; begin: () => boolean; end: () => void };
  onClose: () => void;
  onDone?: () => void;
}

export function ModelReassignPicker(props: ModelReassignPickerProps): JSX.Element {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<CatalogState>({ status: "loading" });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const pickerRef = useRef<HTMLDivElement>(null);
  // 연 단추를 기억해 두고 취소하면 돌려준다 — 선택기가 사라지며 초점이 문서 맨 앞으로 빠졌다.
  // 열 때 초점을 옮기지는 않는다: RunDetail은 할 일이 바뀔 때 선택기를 한 번 그렸다 닫으므로 방금 누른 행의 초점을 빼앗는다.
  const [opener] = useState(() => document.activeElement);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [opened] = useState(() => ({
    client: getMissionClient(), reconnects: useMissionConnectionStore.getState().reconnects,
    mission: props.mission.id, task: props.task.id, action: props.action,
  }));
  const officeCurrent = () => {
    const connection = useMissionConnectionStore.getState();
    return opened.client === getMissionClient() && opened.reconnects === connection.reconnects &&
      connection.status !== "disconnected" && opened.mission === props.mission.id &&
      opened.task === props.task.id && opened.action === props.action;
  };
  const [selected, setSelected] = useState<Binding | null>(null);
  const [error, setError] = useState<MissionUiError | null>(null);
  useEffect(() => {
    const picker = pickerRef.current;
    if (error && picker && document.activeElement === picker) {
      picker.querySelector('[role="alert"]')?.scrollIntoView?.({ block: "nearest" });
    }
  }, [error]);
  const bindings = catalog.status === "ready" ? catalog.bindings.filter((binding) =>
    binding.enabled && props.mission.policy.allowed_binding_ids.includes(binding.id)
  ) : [];
  const selectionAvailable = selected !== null && bindings.includes(selected);
  useEffect(() => {
    // 허용 목록에서 빠진 모델은 다시 허용되더라도 이전 선택을 복원하지 않는다.
    if (selected && !selectionAvailable) setSelected(null);
  }, [selected, selectionAvailable]);
  const loadError = catalog.status === "failed"
    ? missionError(t, catalog.cause ?? new Error(t("missions.sync.noClient")))
    : null;
  // 선택기를 연 순간(할 일이 바뀌면 그 순간)의 전제 — 사용자는 이 상태를 보고 모델을 바꾸기로 했다.
  const guardRef = useRef<TaskActionGuard | null>(null);
  if (guardRef.current === null || guardRef.current.taskId !== props.task.id) {
    guardRef.current = selectTaskActionGuard(useMissionStore.getState(), props.task);
  }

  useEffect(() => {
    let alive = true;
    setCatalog({ status: "loading" });
    const client = getMissionClient();
    if (!client) {
      setCatalog({ status: "failed", cause: null });
      return;
    }
    client.bindingList().then(
      (result) => {
        if (alive) setCatalog({ status: "ready", bindings: result.bindings });
      },
      (cause: unknown) => {
        if (alive) setCatalog({ status: "failed", cause });
      },
    );
    return () => {
      alive = false;
    };
  }, [props.mission.id, props.task.id, loadAttempt]);

  const pick = async (binding: Binding) => {
    if (submitting.current) return;
    const client = getMissionClient();
    if (!client) {
      setError(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    const guard = guardRef.current ?? selectTaskActionGuard(useMissionStore.getState(), props.task);
    if (props.taskControl && !props.taskControl.begin()) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await mutateWithResync(props.mission.id, (latest) => {
        // 할 일이 사라졌거나 연 순간과 상태·배정·실행·시도 수가 달라졌으면 요청하지 않는다.
        if (props.office && (!officeCurrent() || !pickerRef.current ||
          useMissionStore.getState().tasks[guard.taskId]?.mission_id !== latest.id ||
          !bindings.includes(binding) || !bindingSupportsTask(binding, props.task.kind))) return null;
        if (!latest.policy.allowed_binding_ids.includes(binding.id)) return null;
        if (!taskActionGuardHolds(useMissionStore.getState(), guard)) return null;
        return client.missionTaskControl({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          task_id: props.task.id,
          action: props.action,
          binding_id: binding.id,
        });
      });
      if (props.office) {
        if (!officeCurrent()) return;
        await syncMissionFromHint(props.mission.id, result.event_seq);
        if (!officeCurrent() || !pickerRef.current) return;
      }
      props.onDone?.();
      // 할 일을 바꾸면 이전 선택기는 사라지지만 RunDetail의 열림 상태는 공유된다.
      // 늦게 끝난 배정이 새로 연 선택기를 닫지 않도록 요청한 선택기가 남아 있을 때만 닫는다.
      if (pickerRef.current) props.onClose();
    } catch (cause) {
      setError(missionError(t, cause));
    } finally {
      submitting.current = false;
      props.taskControl?.end();
      setBusy(false);
    }
  };

  const cancel = () => {
    if (busy) return;
    props.onClose();
    if (opener instanceof HTMLElement) opener.focus();
  };

  return (
    <div className="mission-inline-confirm mission-reassign-picker" data-testid="reassign-picker"
      id={props.id} ref={pickerRef} role="group" aria-labelledby={titleId} tabIndex={-1}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) cancel();
      }}>
      <p id={titleId}>{t("missions.detail.reassignPick")}</p>
      {props.office && bindings.length > 0 && <div className="office-drag"
        draggable={!busy} onDragStart={event => {
          event.dataTransfer.setData("application/x-iyagi-task", props.task.id);
          event.dataTransfer.effectAllowed = "copy";
        }}>{props.task.title} · {t("missions.office.drag")}</div>}
      {catalog.status === "loading" ? (
        <p className="muted" role="status">{t("missions.detail.reassignLoading")}</p>
      ) : loadError ? (
        <MissionErrorNotice
          error={{ ...loadError, message: t("missions.detail.reassignLoadFailed"), action: "retry" }}
          onRetry={() => {
            // 목록이 갱신되면 재시도 버튼은 사라진다. 다음 Tab은 첫 선택지로 이어진다.
            pickerRef.current?.focus();
            setLoadAttempt(attempt => attempt + 1);
          }}
        />
      ) : bindings.length === 0 ? (
        <p className="muted" role="status">{t("missions.detail.reassignEmpty")}</p>
      ) : (
        bindings.map((binding) => {
          const supported = bindingSupportsTask(binding, props.task.kind);
          return (
            <button
              key={binding.id}
              type="button"
              aria-pressed={props.office ? selected?.id === binding.id : undefined}
              onDragOver={event => {
                if (props.office && supported && !event.currentTarget.disabled &&
                  event.dataTransfer.types.includes("application/x-iyagi-task")) event.preventDefault();
              }}
              onDrop={event => {
                if (!props.office || !supported || event.currentTarget.disabled ||
                  event.dataTransfer.getData("application/x-iyagi-task") !== props.task.id) return;
                event.preventDefault();
                setSelected(binding);
              }}
              disabled={busy || props.taskControl?.busy || !supported}
              title={supported
                ? t(props.action === "retry" ? "missions.detail.reassignRetryTitle" : "missions.detail.reassignOnlyTitle", { model: binding.model_id })
                : t("missions.compatibility.unsupported")}
              onClick={event => {
                if (props.office) {
                  setSelected(binding);
                  return;
                }
                // 요청 중 단추가 비활성화되거나 정책 갱신으로 사라져도 다음 Tab은 선택지로 이어진다.
                if (document.activeElement === event.currentTarget) pickerRef.current?.focus({ preventScroll: true });
                void pick(binding);
              }}
            >
              {props.office && <svg width="44" height="36" viewBox="80 0 56 46" aria-hidden="true">
                <use href="#office-bot" width="160" height="100" />
              </svg>}
              {props.office && `${runtimeNames[binding.runtime]} · `}{binding.label} · {binding.model_id}
              {!supported ? <> — {t("missions.compatibility.unsupported")}</> : null}
            </button>
          );
        })
      )}
      {props.office && selectionAvailable && <button type="button" className="primary"
        disabled={busy || props.taskControl?.busy} onClick={event => {
          if (document.activeElement === event.currentTarget) pickerRef.current?.focus({ preventScroll: true });
          void pick(selected);
        }}>
        {t(props.action === "retry" ? "missions.detail.actionReassign" : "missions.office.assign")} · {selected.label} · {selected.model_id}
      </button>}
      {/* Closing mid-request would not stop it: the "cancelled" change would still land. */}
      <button type="button" disabled={busy} aria-keyshortcuts="Escape" onClick={cancel}>
        {t("missions.common.cancel")}
      </button>
      {error ? <MissionErrorNotice error={error} /> : null}
    </div>
  );
}
