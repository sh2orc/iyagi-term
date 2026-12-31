/**
 * 보관 후 되돌리기 토스트(05 §2·§8).
 *
 * 보관은 탭을 닫으므로 MissionPage 안에는 되돌리기 버튼을 둘 곳이 없고, 워크벤치
 * toast는 문자열만 받는다. 그래서 이 토스트는 document.body에 자기 root를 하나
 * 만들어 스스로 그리고 스스로 치운다(작업 화면의 보관은 한 번에 하나). 되돌리기는
 * mission.control(unarchive)이고, 성공하면 탭을 다시 연다.
 *
 * 통합 관제의 일괄 보관도 같은 토스트로 그 묶음만 되돌린다. 닫힌 탭이 없으므로 탭을 열지 않고 결과만
 * 알리며, 일부가 실패하면 그 작업만 남겨 다시 되돌린다. 작업 공간 정리 안내는 붙이지 않는다.
 * 연달아 보관하면 묶음마다 하나씩 쌓이고, 만료·실패·닫기는 서로 영향을 주지 않는다.
 *
 * 보관한 작업의 작업 공간을 정리할 수 있으면(계약 D) 짧은 안내와 목록 열기만 덧붙인다 —
 * 별도 팝업은 띄우지 않고, 사용량 조회 실패는 조용히 숨긴다.
 *
 * 낭독 영역은 겹치지 않는다: 안내 문구·정리 안내는 각자 role="status", 되돌리기 실패는
 * MissionErrorNotice의 role="alert" — 토스트 전체를 status로 감싸면 alert가 그 안에 중첩된다.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useShallow } from "zustand/react/shallow";
import { ignoreSecondClick } from "../../app/confirmGestures";
import type { Mission } from "../../generated/Mission";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { MissionErrorNotice, missionError, type MissionUiError } from "./errors";
import { mutateWithResync } from "./mutation";
import { useMissionStore } from "./store";
import { newRequestId } from "./viewUtils";
import { useWorkspaceUsage } from "./WorkspaceCleanup";
import { formatStorageSize, workspaceCleanable, workspaceUsageEntry } from "./workspaceUsage";
// missionPage.css를 읽으면 관제에서 missions.css보다 먼저 적용되어 작업 화면의 간격이 바뀐다.
import "./integration.css";

/** 토스트를 조작하지 않는 동안의 표시 시간. */
export const ARCHIVE_UNDO_MS = 8000;
/** 한 번에 보내는 요청 수. 관제의 일괄 제어와 같다. */
const REQUEST_GROUP = 6;

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

type UndoState = "archived" | "undoing" | "syncing" | "stillArchived" | "unarchived" | MissionUiError;

type ArchivedMission = Pick<Mission, "id" | "title">;

interface ActiveToast {
  root: Root;
  host: HTMLElement;
  batch: boolean;
  unsubscribe: () => void;
}

const active = new Set<ActiveToast>();
/** 떠 있는 토스트를 쌓는 자리. */
let stack: HTMLElement | null = null;
/** 토스트로 들어오기 전 초점. 토스트끼리 오갈 때는 바꾸지 않는다 — 하나를 끝낸 초점이 다른 토스트의 단추로 가면 이어 누른 키가 그 묶음까지 처리한다. */
let focusOrigin: HTMLElement | null = null;

/** 창이 가려졌거나 다른 앱이 앞에 있는가 — 그동안은 되돌리기 시간을 세지 않는다. */
function windowAway(): boolean {
  return document.hidden || !document.hasFocus();
}

function dispose(handle: ActiveToast): void {
  if (!active.delete(handle)) return;
  handle.unsubscribe();
  // 자기 이벤트 처리 중에 root를 동기로 치우지 않는다.
  setTimeout(() => {
    handle.root.unmount();
    handle.host.remove();
    if (active.size) return;
    stack?.remove();
    stack = focusOrigin = null;
  }, 0);
}

/** 떠 있는 보관 토스트를 모두 닫는다(시험 정리). */
export function dismissArchiveUndoToast(): void {
  active.forEach(dispose);
}

export function showArchiveUndoToast(params: { missionId: string; title: string }): void {
  show([{ id: params.missionId, title: params.title }], false);
}

/** 통합 관제에서 함께 보관한 작업만 한 번에 되돌린다. 앞선 토스트는 그대로 둔다. */
export function showBatchArchiveUndoToast(missions: readonly ArchivedMission[]): void {
  show(missions, true);
}

function show(missions: readonly ArchivedMission[], batch: boolean): void {
  if (typeof document === "undefined") return;
  if (!batch) active.forEach(handle => { if (!handle.batch) dispose(handle); });
  if (!stack?.isConnected) {
    stack = document.body.appendChild(document.createElement("div"));
    stack.className = "toast mission-undo-toasts";
  }
  const host = document.createElement("div");
  host.className = "mission-undo-toast-host";
  stack.prepend(host);
  // 별도 루트의 되돌리기가 보관 당시 연결보다 오래 남지 않도록 한다.
  const handle: ActiveToast = {
    root: createRoot(host), host, batch,
    unsubscribe: subscribeMissionClient(() => dispose(handle)),
  };
  active.add(handle);
  handle.root.render(
    <ArchiveUndoToast
      missions={missions}
      batch={batch}
      isActive={() => active.has(handle)}
      onDone={() => dispose(handle)}
    />,
  );
}

async function inGroups(missions: readonly ArchivedMission[], run: (id: string) => Promise<void>): Promise<void> {
  for (let i = 0; i < missions.length; i += REQUEST_GROUP) {
    await Promise.all(missions.slice(i, i + REQUEST_GROUP).map(mission => run(mission.id)));
  }
}

function ArchiveUndoToast(props: {
  missions: readonly ArchivedMission[];
  batch: boolean;
  isActive: () => boolean;
  onDone: () => void;
}): JSX.Element {
  const { t } = useI18n();
  // 아직 되돌리지 못한 작업. 모두 되돌린 뒤에는 결과 안내에 쓴다.
  const [missions, setMissions] = useState(props.missions);
  const first = missions[0];
  const [state, setState] = useState<UndoState>("archived");
  const [tabLimit, setTabLimit] = useState(false);
  const busy = state === "undoing" || state === "syncing";
  const error = typeof state === "string" ? null : state;
  // 결과가 불확실하면 보관 상태를 다시 확인한 뒤에만 해제 요청을 보낸다.
  const undoDisabled = busy || error?.action === "resync";
  const [focusInside, setFocusInside] = useState(false);
  const [pointerInside, setPointerInside] = useState(false);
  const [away, setAway] = useState(windowAway);
  const { batch, onDone } = props;
  const workspace = useWorkspaceUsage(first.id, !batch);
  const workspaceEntry = workspaceUsageEntry(workspace.usage, first.id);
  const toast = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    if (toast.current?.contains(document.activeElement) && focusOrigin?.isConnected) {
      focusOrigin.focus({ preventScroll: true });
    }
    onDone();
  }, [onDone]);
  const observed = useMissionStore(useShallow(s => missions.map(({ id }) => s.missions[id])));
  const archivedRevisions = useRef(new Map<string, bigint>());
  useEffect(() => {
    // 보관 직후에는 이전 요약이 남아 있다. 보관을 확인한 뒤 더 새 버전에서
    // 목록 등의 보관 해제가 확인되면 더 이상 되돌리기를 제안하지 않는다.
    if (state === "undoing" || state === "syncing" || state === "unarchived") return;
    const left = missions.filter(({ id }, i) => {
      const mission = observed[i];
      if (!mission) return true;
      const revision = BigInt(mission.revision);
      const archivedRevision = archivedRevisions.current.get(id);
      if (archivedRevision !== undefined && revision <= archivedRevision) return true;
      if (mission.archived_at === null) return archivedRevision === undefined;
      archivedRevisions.current.set(id, revision);
      return true;
    });
    if (!left.length) close();
    else if (left.length < missions.length) setMissions(left);
  }, [observed, missions, state, close]);

  const keepOpen = focusInside || pointerInside || busy || error !== null || away || tabLimit;
  // 상태 확인에 실패한 뒤 Enter를 누르면 보관 해제를 다시 보내지 않고 조회를 재시도한다.
  const primaryButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (busy || !refocus.current) return;
    refocus.current = false;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== primaryButton.current) return;
    const target = error?.action === "resync"
      ? toast.current?.querySelector<HTMLButtonElement>('[data-action="resync"]')
      // 묶음을 모두 되돌리면 단추가 사라진다. 들어오기 전 자리로 돌려주고 안내는 시간이 지나면 닫는다.
      : primaryButton.current ?? focusOrigin;
    target?.focus({ preventScroll: true });
    setFocusInside(!!toast.current?.contains(document.activeElement));
  }, [busy, error]);

  useEffect(() => {
    const leave = () => setAway(true);
    const check = () => setAway(windowAway());
    document.addEventListener("visibilitychange", check);
    window.addEventListener("blur", leave);
    window.addEventListener("focus", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", check);
    };
  }, []);

  useEffect(() => {
    if (keepOpen) return;
    const timer = setTimeout(onDone, ARCHIVE_UNDO_MS);
    return () => clearTimeout(timer);
  }, [keepOpen, onDone]);

  const resync = async () => {
    if (busy) return;
    refocus.current = true;
    setState("syncing");
    const client = getMissionClient();
    // syncMission은 조회 실패도 정상 반환한다. 이전에 저장된 보관 여부만 보고 성공으로 판단하지 않는다.
    await inGroups(missions, useMissionStore.getState().syncMission);
    const store = useMissionStore.getState();
    const unconfirmed = missions.find(({ id }) => {
      const sync = store.sync[id];
      return !sync || sync.loading || sync.dirty || sync.error !== null || store.missions[id]?.revision !== sync.revision;
    });
    if (!client || client !== getMissionClient() || unconfirmed) {
      setState({
        code: null, reasonCode: null, message: t("missions.sync.failed"),
        detail: (unconfirmed && store.sync[unconfirmed.id]?.error) ?? null, action: "resync",
      });
      return;
    }
    const left = missions.filter(({ id }) => store.missions[id].archived_at !== null);
    if (left.length) setMissions(left);
    setState(left.length ? "stillArchived" : "unarchived");
  };

  const open = () => {
    // 닫거나 교체한 토스트는 지연된 unmount 전에도 탭을 열지 않는다.
    if (!props.isActive()) return;
    if (useWorkbenchStore.getState().openMissionTab(first.id, first.title) === null) {
      // 보관 해제는 끝났다. 겹치는 전역 알림 대신 여기서 탭 열기만 다시 시도한다.
      const store = useWorkbenchStore.getState();
      if (store.toast === t("missions.tabLimit", { count: MAX_MISSION_TABS })) store.setToast(null);
      setState("unarchived");
      setTabLimit(true);
      return;
    }
    onDone();
  };

  const undo = async () => {
    if (undoDisabled || !props.isActive()) return;
    const client = getMissionClient();
    if (!client) {
      setState(missionError(t, new Error(t("missions.sync.noClient"))));
      return;
    }
    refocus.current = true;
    setState("undoing");
    const failures = new Map<string, MissionUiError>();
    await inGroups(missions, async id => {
      if (client !== getMissionClient()) return;
      try {
        // 보관 직후라 store의 archived_at은 아직 비어 있을 수 있다 — 종료 상태만 전제로 본다.
        await mutateWithResync(id, (current) =>
          TERMINAL.has(current.state)
            ? client.missionControl({
                request_id: newRequestId(),
                mission_id: current.id,
                expected_revision: current.revision,
                action: "unarchive",
              })
            : null,
        );
      } catch (cause) {
        failures.set(id, missionError(t, cause));
      }
    });
    if (client !== getMissionClient()) return;
    if (!batch && !failures.size) {
      open();
      void useMissionStore.getState().syncMission(first.id);
      return;
    }
    // 토스트를 먼저 닫았어도 되돌린 작업은 열려 있는 목록에 다시 나타나야 한다.
    if (batch) void useMissionStore.getState().refreshSummaries();
    if (!props.isActive()) return;
    if (!failures.size) {
      setState("unarchived");
      return;
    }
    setMissions(missions.filter(mission => failures.has(mission.id)));
    // 하나라도 결과가 불확실하면 상태부터 확인하게 한다.
    const errors = [...failures.values()];
    setState(errors.find(({ action }) => action === "resync") ?? errors[0]);
  };

  const openList = () => {
    useWorkbenchStore.getState().openModal({ kind: "mission-list" });
    onDone();
  };
  const firstTitle = first.title || t("missions.tabTitle");
  const title = missions.length > 1
    ? t("missions.control.titleAndMore", { title: firstTitle, count: missions.length - 1 }) : firstTitle;
  const status = tabLimit ? `${t("missions.control.unarchived")} ${t("missions.tabLimit", { count: MAX_MISSION_TABS })}`
    : state === "syncing" ? t("missions.sync.loading")
    : t(`missions.control.${typeof state === "string" ? state : "undoUnconfirmed"}`);
  return (
    <div
      ref={toast}
      className="toast mission-undo-toast"
      // 나란히 놓인 같은 이름의 단추가 어느 묶음의 것인지 읽어 준다.
      role={batch ? "group" : undefined}
      aria-label={batch ? title : undefined}
      data-testid="archive-undo-toast"
      // 닫은 자리로 다른 토스트가 내려온다. 더블클릭의 둘째 누름이 그 토스트까지 닫지 않게 한다.
      onClickCapture={ignoreSecondClick}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.repeat || event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      onFocus={({ relatedTarget }) => {
        if (relatedTarget instanceof HTMLElement && !stack?.contains(relatedTarget)) focusOrigin = relatedTarget;
        setFocusInside(true);
      }}
      onBlur={(event) => setFocusInside(event.currentTarget.contains(event.relatedTarget))}
      onPointerEnter={() => setPointerInside(true)}
      onPointerLeave={() => setPointerInside(false)}
    >
      <span role="status" aria-atomic="true" aria-label={state === "archived" ? t("missions.control.archivedNamed", { title }) : `${title} · ${status}`}>
        {status}
      </span>
      <span className="mission-undo-toast-title">{title}</span>
      {!(batch && state === "unarchived") && <button ref={primaryButton} type="button" className="link" disabled={undoDisabled}
        onClick={state === "unarchived" ? open : undo} data-testid={state === "unarchived" ? "archive-open" : "archive-undo"}>
        {t(state === "unarchived" ? "missions.banner.open" : "missions.control.undoArchive")}
      </button>}
      <button
        type="button"
        className="mission-undo-toast-close"
        aria-label={t("missions.common.close")}
        aria-keyshortcuts="Escape"
        onClick={close}
      >
        ×
      </button>
      {(state === "archived" || state === "stillArchived") && workspaceEntry !== null && workspaceCleanable(workspaceEntry) ? (
        <span className="mission-undo-toast-hint" role="status" data-testid="archive-cleanup-hint">
          {t("missions.workspaceCleanup.archivedHint", { size: formatStorageSize(workspaceEntry.bytes) })}{" "}
          <button
            type="button"
            className="link"
            onClick={openList}
            data-testid="archive-cleanup-open-list"
          >
            {t("missions.workspaceCleanup.openList")}
          </button>
        </span>
      ) : null}
      {error ? (
        <MissionErrorNotice
          error={error}
          onRetry={undo}
          onAction={error.action === "resync" ? resync : error.action === "open_list" ? openList : undefined}
        />
      ) : null}
    </div>
  );
}
