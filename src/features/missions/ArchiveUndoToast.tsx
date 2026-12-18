/**
 * 보관 후 되돌리기 토스트(05 §2·§8).
 *
 * 보관은 탭을 닫으므로 MissionPage 안에는 되돌리기 버튼을 둘 곳이 없고, 워크벤치
 * toast는 문자열만 받는다. 그래서 이 토스트는 document.body에 자기 root를 하나
 * 만들어 스스로 그리고 스스로 치운다(한 번에 하나). 되돌리기는
 * mission.control(unarchive)이고, 성공하면 탭을 다시 연다.
 *
 * 보관한 작업의 작업 공간을 정리할 수 있으면(계약 D) 짧은 안내와 목록 열기만 덧붙인다 —
 * 별도 팝업은 띄우지 않고, 사용량 조회 실패는 조용히 숨긴다.
 *
 * 낭독 영역은 겹치지 않는다: 안내 문구·정리 안내는 각자 role="status", 되돌리기 실패는
 * MissionErrorNotice의 role="alert" — 토스트 전체를 status로 감싸면 alert가 그 안에 중첩된다.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useI18n } from "../../i18n";
import { MAX_MISSION_TABS, useWorkbenchStore } from "../../store/workbenchStore";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { MissionErrorNotice, missionError, type MissionUiError } from "./errors";
import { mutateWithResync } from "./mutation";
import { useMissionStore } from "./store";
import { newRequestId } from "./viewUtils";
import { useWorkspaceUsage } from "./WorkspaceCleanup";
import { formatStorageSize, workspaceCleanable, workspaceUsageEntry } from "./workspaceUsage";
import "./missionPage.css";

/** 토스트를 조작하지 않는 동안의 표시 시간. */
export const ARCHIVE_UNDO_MS = 8000;

const TERMINAL = new Set(["completed", "failed", "cancelled"]);

type UndoState = "archived" | "undoing" | "syncing" | "stillArchived" | "unarchived" | MissionUiError;

interface ActiveToast {
  root: Root;
  host: HTMLElement;
  unsubscribe: () => void;
}

let active: ActiveToast | null = null;

/** 창이 가려졌거나 다른 앱이 앞에 있는가 — 그동안은 되돌리기 시간을 세지 않는다. */
function windowAway(): boolean {
  return document.hidden || !document.hasFocus();
}

function dispose(handle: ActiveToast): void {
  if (active !== handle) return;
  active = null;
  handle.unsubscribe();
  // 자기 이벤트 처리 중에 root를 동기로 치우지 않는다.
  setTimeout(() => {
    handle.root.unmount();
    handle.host.remove();
  }, 0);
}

/** 떠 있는 보관 토스트를 닫는다(새 토스트·시험 정리). */
export function dismissArchiveUndoToast(): void {
  if (active) dispose(active);
}

export function showArchiveUndoToast(params: { missionId: string; title: string }): void {
  dismissArchiveUndoToast();
  if (typeof document === "undefined") return;
  const host = document.createElement("div");
  host.className = "mission-undo-toast-host";
  document.body.appendChild(host);
  // 별도 루트의 되돌리기가 보관 당시 연결보다 오래 남지 않도록 한다.
  const handle: ActiveToast = {
    root: createRoot(host), host,
    unsubscribe: subscribeMissionClient(() => dispose(handle)),
  };
  active = handle;
  handle.root.render(
    <ArchiveUndoToast
      missionId={params.missionId}
      title={params.title}
      isActive={() => active === handle}
      onDone={() => dispose(handle)}
    />,
  );
}

function ArchiveUndoToast(props: {
  missionId: string;
  title: string;
  isActive: () => boolean;
  onDone: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const [state, setState] = useState<UndoState>("archived");
  const [tabLimit, setTabLimit] = useState(false);
  const busy = state === "undoing" || state === "syncing";
  const error = typeof state === "string" ? null : state;
  // 결과가 불확실하면 보관 상태를 다시 확인한 뒤에만 해제 요청을 보낸다.
  const undoDisabled = busy || error?.action === "resync";
  const [focusInside, setFocusInside] = useState(false);
  const focusOrigin = useRef<HTMLElement | null>(null);
  const [pointerInside, setPointerInside] = useState(false);
  const [away, setAway] = useState(windowAway);
  const workspace = useWorkspaceUsage(props.missionId);
  const workspaceEntry = workspaceUsageEntry(workspace.usage, props.missionId);
  const { onDone } = props;
  const toast = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    if (toast.current?.contains(document.activeElement) && focusOrigin.current?.isConnected) {
      focusOrigin.current.focus({ preventScroll: true });
    }
    onDone();
  }, [onDone]);
  const observedMission = useMissionStore(s => s.missions[props.missionId]);
  const archivedRevision = useRef<bigint>();
  useEffect(() => {
    // 보관 직후에는 이전 요약이 남아 있다. 보관을 확인한 뒤 더 새 버전에서
    // 목록 등의 보관 해제가 확인되면 더 이상 되돌리기를 제안하지 않는다.
    if (!observedMission || state === "undoing" || state === "syncing" || state === "unarchived") return;
    const revision = BigInt(observedMission.revision);
    if (archivedRevision.current !== undefined && revision <= archivedRevision.current) return;
    if (observedMission.archived_at !== null) archivedRevision.current = revision;
    else if (archivedRevision.current !== undefined) close();
  }, [observedMission, state, close]);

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
      : primaryButton.current;
    target?.focus();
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
    await useMissionStore.getState().syncMission(props.missionId);
    const store = useMissionStore.getState();
    const sync = store.sync[props.missionId];
    const mission = store.missions[props.missionId];
    if (!client || client !== getMissionClient() || !sync || sync.loading || sync.dirty ||
        sync.error !== null || !mission || mission.revision !== sync.revision) {
      setState({
        code: null, reasonCode: null, message: t("missions.sync.failed"),
        detail: sync?.error ?? null, action: "resync",
      });
      return;
    }
    setState(mission.archived_at === null ? "unarchived" : "stillArchived");
  };

  const open = () => {
    // 닫거나 교체한 토스트는 지연된 unmount 전에도 탭을 열지 않는다.
    if (!props.isActive()) return;
    if (useWorkbenchStore.getState().openMissionTab(props.missionId, props.title) === null) {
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
    try {
      // 보관 직후라 store의 archived_at은 아직 비어 있을 수 있다 — 종료 상태만 전제로 본다.
      await mutateWithResync(props.missionId, (current) =>
        TERMINAL.has(current.state)
          ? client.missionControl({
              request_id: newRequestId(),
              mission_id: current.id,
              expected_revision: current.revision,
              action: "unarchive",
            })
          : null,
      );
      if (client !== getMissionClient()) return;
      open();
      void useMissionStore.getState().syncMission(props.missionId);
    } catch (cause) {
      if (!props.isActive()) return;
      setState(missionError(t, cause));
    }
  };

  const openList = () => {
    useWorkbenchStore.getState().openModal({ kind: "mission-list" });
    onDone();
  };
  const title = props.title || t("missions.tabTitle");
  const status = tabLimit ? `${t("missions.control.unarchived")} ${t("missions.tabLimit", { count: MAX_MISSION_TABS })}`
    : state === "syncing" ? t("missions.sync.loading")
    : t(`missions.control.${typeof state === "string" ? state : "undoUnconfirmed"}`);
  return (
    <div
      ref={toast}
      className="toast mission-undo-toast"
      data-testid="archive-undo-toast"
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.repeat || event.nativeEvent.isComposing ||
          event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      onFocus={({ currentTarget, relatedTarget }) => {
        if (relatedTarget instanceof HTMLElement && !currentTarget.contains(relatedTarget)) {
          focusOrigin.current = relatedTarget;
        }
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
      <button ref={primaryButton} type="button" className="link" disabled={undoDisabled}
        onClick={state === "unarchived" ? open : undo} data-testid={state === "unarchived" ? "archive-open" : "archive-undo"}>
        {t(state === "unarchived" ? "missions.banner.open" : "missions.control.undoArchive")}
      </button>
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
