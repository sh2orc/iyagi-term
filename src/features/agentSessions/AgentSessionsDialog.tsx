/**
 * "최근 에이전트 세션" 대화상자(04-ui.md §5).
 *
 * 데몬이 기록한 세션(`agent_session.list`)을 그대로 보여 주기만 한다.
 * 자동 재실행은 없다 — 살아 있으면 그 pane으로 "이동", 끝났으면 사용자가
 * "이어서 열기"를 눌렀을 때만 기록된 cwd에서 새 실행을 만든다.
 */

import { memo, useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import type { AgentSessionRecord } from "../../generated/AgentSessionRecord";
import type { DaemonClient } from "../daemon/client";
import { getManagedRunDeps } from "../workloads/managedRunDeps";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useController } from "../../app/controllerContext";
import { cyclePanelTab } from "../../app/dialogFocus";
import { agentDisplayName } from "../terminal/agentNames";
import { abbreviateHome } from "../terminal/displayPath";
import { findLeaf } from "../terminal/splitTree";
import { useI18n } from "../../i18n";
import { agentSessionActions } from "./actions";
import { relativeTimeText, resumeInfoFrom, sessionDisplayLabel } from "./types";

/** 목록을 읽고 지우는 데 필요한 최소 클라이언트(시험 주입 seam). */
export type AgentSessionsClient = Pick<DaemonClient, "agentSessionList" | "agentSessionForget">;

export interface AgentSessionsDialogProps {
  /** 없으면 모듈 seam(managedRunDeps)의 클라이언트를 쓴다. */
  client?: AgentSessionsClient | null;
  /** 주면 첫 로딩을 건너뛴다(시험·미리보기). */
  records?: AgentSessionRecord[];
  onClose?: () => void;
}

type LoadState =
  | { status: "loading"; keepSearch?: boolean }
  | { status: "ready"; records: AgentSessionRecord[] }
  | { status: "error" };

/** 상대 시각 기준점을 다시 잡는 주기 — 목록이 열려 있는 동안에도 흐른다. */
const NOW_REFRESH_MS = 30_000;
const fold = (text: string) => text.normalize("NFC").toLowerCase();

export function AgentSessionsDialog(props: AgentSessionsDialogProps): JSX.Element {
  const { t, language } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const dialogRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useCallback(() => {
    // 이미 닫은 창의 재개 요청이 뒤늦게 끝나도 새 창의 초점을 빼앗지 않는다.
    if (dialogRef.current?.isConnected) (props.onClose ?? closeModal)();
  }, [props.onClose, closeModal]);
  const client = props.client !== undefined ? props.client : (getManagedRunDeps()?.client ?? null);
  // 목록을 연 터미널의 경로를 기준으로 삼아 조회 중 백그라운드의 cd에 흔들리지 않게 한다.
  const [folder] = useState(() => {
    const { focusedLeafId, panes, tabs, activeTabId } = useWorkbenchStore.getState();
    const tab = tabs.find((candidate) => candidate.id === activeTabId);
    return focusedLeafId && tab?.kind === "terminal" && findLeaf(tab.root, focusedLeafId)
      ? panes[focusedLeafId]?.cwd ?? null
      : null;
  });
  const homeDir = useWorkbenchStore((s) => s.homeDir);
  const [folderOnly, setFolderOnly] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const cwd = folderOnly ? folder : null;
  const [state, setState] = useState<LoadState>(() =>
    props.records ? { status: "ready", records: props.records } : { status: "loading" },
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const forgettingIds = useRef(new Set<string>());
  const [forgetting, setForgetting] = useState<ReadonlySet<string>>(() => new Set());
  const resumingIds = useRef(new Set<string>());
  const [resuming, setResuming] = useState<ReadonlySet<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const [revision, reload] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    if (props.records && revision === 0) return;
    if (!client) {
      setState({ status: "error" });
      return;
    }
    let current = true;
    // 제거 응답을 기다리다 검색창으로 돌아온 경우, 갱신 중에도 입력과 초점을 유지한다.
    setState({ status: "loading", keepSearch: searchRef.current?.matches(":focus") });
    void client
      .agentSessionList(cwd ? { limit: 100, cwd } : { limit: 100 })
      .then((records) => {
        if (!current) return;
        setNow(Date.now());
        setState({ status: "ready", records });
      })
      .catch(() => {
        // 구 데몬(메서드 없음)도 여기로 온다 — 목록 대신 안내 문구를 낸다.
        if (current) setState({ status: "error" });
      });
    return () => { current = false; };
  }, [client, cwd, props.records, revision]);

  // 상대 시각은 목록을 열어 둔 동안에도 흘러간다 — 로드 때 말고도 주기적으로
  // 기준점을 다시 잡는다. 행을 다시 읽지는 않는다(목록은 사용자 동작으로만).
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), NOW_REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  const actions = useMemo(
    () =>
      agentSessionActions({
        client: client ?? { agentSessionForget: async () => ({ forgotten: false }) },
        controller,
        close,
        reload,
        onError: setActionError,
      }),
    [client, controller, close],
  );

  const scoped = useMemo(() => {
    if (state.status !== "ready") return [];
    return cwd ? state.records.filter((record) => record.cwd === cwd) : state.records;
  }, [state, cwd]);
  const term = fold(query.trim());
  const searching = term.length > 0;
  // 검색을 시작할 때만 각 필드를 정규화하고, 같은 목록에서 이어 치는 동안 재사용한다.
  const searchFields = useMemo(() => {
    if (!searching) return null;
    return scoped.map(record => [
      record.title ?? "", record.agent_session_id, record.agent, agentDisplayName(record.agent),
      record.cwd, abbreviateHome(record.cwd, homeDir),
    ].map(fold));
  }, [scoped, searching, homeDir, language]);
  const records = useMemo(() => searchFields
    ? scoped.filter((_, index) => searchFields[index].some(value => value.includes(term)))
    : scoped, [scoped, searchFields, term]);

  // 제거한 행의 단추가 사라지면 초점이 body로 빠져 Esc가 대화상자에 닿지 않고 Tab은 뒤의 탭 막대로 샜다 —
  // 다시 읽은 목록에서 같은 자리의 행(마지막이었으면 그 위, 다 지웠으면 닫기)으로 돌려놓는다.
  const forgottenAt = useRef<number | null>(null);
  const onResume = useCallback(async (record: AgentSessionRecord) => {
    if (resumingIds.current.has(record.id)) return;
    resumingIds.current.add(record.id);
    setResuming(new Set(resumingIds.current));
    try {
      await actions.resume(record);
    } finally {
      resumingIds.current.delete(record.id);
      setResuming(new Set(resumingIds.current));
    }
  }, [actions]);
  const onForget = useCallback(async (record: AgentSessionRecord, button: HTMLButtonElement) => {
    if (forgettingIds.current.has(record.id)) return;
    forgettingIds.current.add(record.id);
    setActionError(null);
    setForgetting(new Set(forgettingIds.current));
    // 검색으로 순서가 바뀌어도 행을 다시 그리지 않도록 제거할 때만 현재 위치를 구한다.
    const buttons = dialogRef.current?.querySelectorAll(".agent-session-forget");
    forgottenAt.current = buttons ? Array.from(buttons).indexOf(button) : null;
    try {
      await actions.forget(record);
    } finally {
      forgettingIds.current.delete(record.id);
      setForgetting(new Set(forgettingIds.current));
    }
  }, [actions]);
  useEffect(() => {
    const at = forgottenAt.current;
    if (at === null || state.status === "loading") return;
    forgottenAt.current = null;
    const dialog = dialogRef.current;
    if (!dialog || dialog.contains(document.activeElement)) return;
    const rows = dialog.querySelectorAll(".agent-session-row");
    const next = rows[Math.min(at, rows.length - 1)]?.querySelector<HTMLElement>(".agent-session-forget")
      ?? dialog.querySelector<HTMLElement>(".agent-session-close");
    next?.focus();
  }, [state]);

  return (
    <div
      ref={dialogRef}
      className="agent-sessions-dialog"
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (e.repeat) return;
          if (query && e.target instanceof HTMLInputElement && e.target.type === "search") setQuery("");
          else close();
        } else if (e.key === "Tab" && !e.ctrlKey && !e.metaKey) {
          cyclePanelTab(e);
        }
      }}
    >
      <h2 id="agent-sessions-title">{t("agentSessions.title")}</h2>
      <p className="muted" id="agent-sessions-hint">{t("agentSessions.hint")}</p>
      {folder ? (
        <label htmlFor={id + "-folder"} title={folder} style={{ overflowWrap: "anywhere" }}>
          <input id={id + "-folder"} type="checkbox" checked={folderOnly} aria-controls={records.length ? id + "-list" : undefined}
            aria-describedby="agent-sessions-hint" onChange={(event) => setFolderOnly(event.currentTarget.checked)} />{" "}
          {t("agentSessions.onlyFolder", { path: abbreviateHome(folder, homeDir) })}
        </label>
      ) : null}
      {state.status === "loading" ? <p id={id + "-loading"} className="muted" role="status">{t("agentSessions.loading")}</p> : null}
      {state.status === "error" ? <p id={id + "-error"} className="muted" role="alert">{t("agentSessions.error")}</p> : null}
      {(scoped.length > 0 || (state.status === "loading" && state.keepSearch)) && <input ref={searchRef} type="search" className="palette-input" autoComplete="off"
        aria-label={t("agentSessions.filter")} placeholder={t("agentSessions.filter")}
        aria-describedby={state.status === "loading" ? id + "-loading" : !records.length ? id + "-no-matches" : undefined}
        value={query} onChange={event => setQuery(event.currentTarget.value)} />}
      {scoped.length > 0 && !records.length && <p id={id + "-no-matches"} className="muted" role="status">{t("agentSessions.noMatches")}</p>}
      {state.status === "ready" && scoped.length === 0 ? (
        <>
          <p className="muted" role="status">{t(cwd ? "agentSessions.emptyFolder" : "agentSessions.empty")}</p>
          {cwd ? <button type="button" onClick={() => {
            document.getElementById(id + "-folder")?.focus();
            setQuery("");
            setFolderOnly(false);
          }}>{t("agentSessions.showAllFolders")}</button> : null}
        </>
      ) : null}
      {records.length > 0 ? (
        <ul className="agent-session-list" id={id + "-list"} aria-labelledby="agent-sessions-title">
          {records.map(record => (
            <AgentSessionRow
              key={record.id}
              record={record}
              now={now}
              actions={actions}
              forgetting={forgetting.has(record.id)}
              resuming={resuming.has(record.id)}
              onResume={onResume}
              onForget={onForget}
            />
          ))}
        </ul>
      ) : null}
      {actionError ? <p className="muted" role="alert">{actionError}</p> : null}
      <div className="modal-actions">
        {client && (
          <button
            type="button"
            aria-disabled={state.status === "loading" || undefined}
            aria-describedby={state.status === "ready" ? undefined : id + "-" + state.status}
            onClick={() => {
              if (state.status === "loading") return;
              setActionError(null);
              reload();
            }}
          >
            {t("agentSessions.refresh")}
          </button>
        )}
        {/* 다른 대화상자(Modals.tsx)와 같은 초점 규칙: 닫기 버튼이 초점을
            받아 Escape가 바로 이 컨테이너의 핸들러까지 올라온다. */}
        <button type="button" className="agent-session-close" aria-keyshortcuts="Escape" autoFocus onClick={close}>
          {t("agentSessions.close")}
        </button>
      </div>
    </div>
  );
}

const AgentSessionRow = memo(function AgentSessionRow(props: {
  record: AgentSessionRecord;
  now: number;
  actions: ReturnType<typeof agentSessionActions>;
  forgetting: boolean;
  resuming: boolean;
  onResume: (record: AgentSessionRecord) => Promise<void>;
  onForget: (record: AgentSessionRecord, button: HTMLButtonElement) => Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const { record, now, actions, forgetting, resuming, onResume, onForget } = props;
  const homeDir = useWorkbenchStore((s) => s.homeDir);
  const label = sessionDisplayLabel(record.title, record.agent_session_id);
  // 재개 인자를 만들 수 있을 때만 누를 수 있다 — 에이전트 종류와 세션 id의
  // 안전성(isSafeSessionId) 둘 다 resumeInfoFrom이 판정한다.
  const resumable = resumeInfoFrom(record) !== null;
  // 가드 일시정지(08 §5): 살아 있는 대화라도 정지 중이면 "실행 중" 옆에 알린다 —
  // 여기서는 pane 헤더 배지가 보이지 않아 "이동"했을 때 비로소 드러난다. 이유는
  // 파생 인덱스로 문자열 프리미티브 하나만 구독한다(스냅샷마다 행이 다시 그려지지
  // 않게 — TerminalPane의 guardKey와 같은 규율).
  const guardReason = useWorkbenchStore((s) => {
    if (!record.active || !record.pty_session_id) return "";
    const workload = s.workloadBySession.get(record.pty_session_id);
    return workload?.guard?.kind === "SUSPENDED" ? workload.guard.reason : "";
  });
  return (
    <li className={`agent-session-row${record.active ? " active" : ""}`}>
      <span className="agent-session-agent">{agentDisplayName(record.agent)}</span>
      <span className="agent-session-label" title={record.agent_session_id}>{label}</span>
      <span className="agent-session-cwd" title={record.cwd}>{abbreviateHome(record.cwd, homeDir)}</span>
      <span className="agent-session-at" title={record.last_seen_at}>
        {relativeTimeText(record.last_seen_at, now)}
      </span>
      {record.active ? <span className="agent-session-live">{t("agentSessions.active")}</span> : null}
      {guardReason ? (
        <span className="agent-session-suspended" title={t(`queue.guard.reason.${guardReason}`)}>
          {t("agentSessions.suspended")}
        </span>
      ) : null}
      <span className="agent-session-actions">
        {record.active ? (
          <button
            type="button"
            disabled={!record.pty_session_id}
            aria-label={t("agentSessions.gotoAria", { label })}
            title={record.pty_session_id ? undefined : t("agentSessions.gotoUnavailable")}
            onClick={() => actions.focus(record)}
          >
            {t("agentSessions.goto")}
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={!resumable}
            aria-label={t("agentSessions.resumeAria", { label })}
            aria-disabled={resuming || undefined}
            aria-busy={resuming || undefined}
            title={resumable ? undefined : t("agentSessions.notResumable")}
            onClick={() => void onResume(record)}
          >
            {t("agentSessions.resume")}
          </button>
        )}
        <button
          type="button"
          className="agent-session-forget"
          aria-label={t("agentSessions.forgetAria", { label })}
          aria-disabled={forgetting || undefined}
          aria-busy={forgetting || undefined}
          onClick={event => void onForget(record, event.currentTarget)}
        >
          {t("agentSessions.forget")}
        </button>
      </span>
    </li>
  );
});
