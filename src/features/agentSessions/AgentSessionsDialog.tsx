/**
 * "최근 에이전트 세션" 대화상자(04-ui.md §5).
 *
 * 데몬이 기록한 세션(`agent_session.list`)을 그대로 보여 주기만 한다.
 * 자동 재실행은 없다 — 살아 있으면 그 pane으로 "이동", 끝났으면 사용자가
 * "이어서 열기"를 눌렀을 때만 기록된 cwd에서 새 실행을 만든다.
 */

import { createContext, memo, useCallback, useContext, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { shallow } from "zustand/shallow";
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
import { createVisibleTicker } from "../visibleTicker";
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
  | { status: "loading"; keepSearch?: boolean; records?: AgentSessionRecord[] }
  | { status: "ready"; records: AgentSessionRecord[] }
  | { status: "error"; records?: AgentSessionRecord[] };

/** 상대 시각 기준점을 다시 잡는 주기 — 목록이 열려 있는 동안에도 흐른다. */
const subscribeSessionClock = createVisibleTicker(30_000);
const SessionClock = createContext<number | undefined>(undefined);
const fold = (text: string) => text.normalize("NFC").toLowerCase();
// 접근성 이름에서는 연속 공백이 하나로 합쳐진다.
const actionLabelKey = (label: string) => label.trim().replace(/\s+/g, " ");

export function AgentSessionsDialog(props: AgentSessionsDialogProps): JSX.Element {
  const { t, language } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const dialogRef = useRef<HTMLDivElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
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
  // 수동 새로고침에만 이전 행을 넘긴다. 폴더 전환·기록 제거 후에는 새 목록을 기다린다.
  const refreshRows = useRef<AgentSessionRecord[]>();

  useEffect(() => {
    const previous = refreshRows.current;
    refreshRows.current = undefined;
    if (props.records && revision === 0) return;
    if (!client) {
      setState({ status: "error" });
      return;
    }
    let current = true;
    // 제거 응답을 기다리다 검색창으로 돌아온 경우, 갱신 중에도 입력과 초점을 유지한다.
    setState({ status: "loading", records: previous, keepSearch: searchRef.current?.matches(":focus") });
    void client
      .agentSessionList(cwd ? { limit: 100, cwd } : { limit: 100 })
      .then((records) => {
        if (!current) return;
        if (!Array.isArray(records) || records.some(row =>
          typeof row?.id !== "string" || !row.id.trim() ||
          typeof row.active !== "boolean" ||
          typeof row.agent_session_id !== "string" || typeof row.agent !== "string" ||
          typeof row.cwd !== "string" || (row.title != null && typeof row.title !== "string")
        )) {
          throw new Error("Invalid agent_session.list response");
        }
        setNow(Date.now());
        // 새로고침으로 순서가 바뀌어도 내용이 같은 행은 기존 참조를 유지한다.
        const byId = previous && new Map(previous.map(row => [row.id, row]));
        const next = byId ? records.map(row => {
          const prior = byId.get(row.id);
          return prior && shallow(prior, row) ? prior : row;
        }) : records;
        // 순서와 내용이 모두 같으면 검색 필드와 중복 이름 계산도 재사용한다.
        const unchanged = previous && previous.length === next.length && next.every((row, i) => row === previous[i]);
        setState({ status: "ready", records: unchanged ? previous : next });
      })
      .catch(() => {
        // 구 데몬(메서드 없음)도 여기로 온다 — 목록 대신 안내 문구를 낸다.
        if (current) setState({ status: "error", records: previous });
      });
    return () => { current = false; };
  }, [client, cwd, props.records, revision]);

  // 상대 시각은 목록을 열어 둔 동안에도 흘러간다 — 로드 때 말고도 주기적으로
  // 기준점을 다시 잡는다. 행을 다시 읽지는 않는다(목록은 사용자 동작으로만).
  useEffect(() => subscribeSessionClock(() => setNow(Date.now())), []);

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
    if (!state.records) return [];
    return cwd ? state.records.filter((record) => record.cwd === cwd) : state.records;
  }, [state.records, cwd]);
  // 검색으로 일부 행이 숨겨져도 같은 세션의 버튼 이름은 유지한다.
  const duplicateLabelIds = useMemo(() => {
    const firstByLabel = new Map<string, string>();
    const duplicates = new Set<string>();
    for (const record of scoped) {
      const label = actionLabelKey(sessionDisplayLabel(record.title, record.agent_session_id));
      const first = firstByLabel.get(label);
      if (first === undefined) firstByLabel.set(label, record.id);
      else duplicates.add(first).add(record.id);
    }
    return duplicates;
  }, [scoped]);
  const term = fold(query.trim());
  const windowsTerm = term.replace(/\\/g, "/");
  const searching = term.length > 0;
  // 검색을 시작할 때만 각 필드를 정규화하고, 같은 목록에서 이어 치는 동안 재사용한다.
  const searchFields = useMemo(() => {
    if (!searching) return null;
    return scoped.map(record => {
      const fields = [record.title ?? "", record.agent_session_id, record.agent, agentDisplayName(record.agent)].map(fold);
      // 원문과 함께 한 줄로 표시된 제목도 검색한다.
      const displayedTitle = actionLabelKey(fields[0]);
      if (displayedTitle !== fields[0]) fields.push(displayedTitle);
      const paths = [record.cwd, abbreviateHome(record.cwd, homeDir)].map(fold);
      // POSIX 파일명에는 역슬래시가 들어갈 수 있어 Windows 경로만 구분자를 통일한다.
      const windows = /^[a-z]:[\\/]|^\\\\/i.test(record.cwd)
        || /^\/\/[^/\\]+[\\/][^/\\]+/.test(record.cwd); // //server/share
      // 폴더 끝도 경계로 취급해 api/가 api와 그 하위 경로를 찾되 api-old는 제외한다.
      const folders = paths.map(path => {
        const normalized = windows ? path.replace(/\\/g, "/") : path;
        return normalized.endsWith("/") ? normalized : normalized + "/";
      });
      return { fields, windows, paths: folders };
    });
  }, [scoped, searching, homeDir, language]);
  const records = useMemo(() => searchFields
    ? scoped.filter((_, index) => {
      const { fields, paths, windows } = searchFields[index];
      return fields.some(value => value.includes(term)) || paths.some(path => path.includes(windows ? windowsTerm : term));
    })
    : scoped, [scoped, searchFields, term, windowsTerm]);

  // 제거한 행의 단추가 사라지면 초점이 body로 빠져 Esc가 대화상자에 닿지 않고 Tab은 뒤의 탭 막대로 샜다 —
  // 다시 읽은 목록에서 같은 자리의 행(마지막이었으면 그 위, 다 지웠으면 닫기)으로 돌려놓는다.
  const forgottenAt = useRef<number | null>(null);
  const onResume = useCallback(async (record: AgentSessionRecord) => {
    if (resumingIds.current.has(record.id) || forgettingIds.current.has(record.id)) return;
    resumingIds.current.add(record.id);
    setResuming(new Set(resumingIds.current));
    try {
      await actions.resume(record);
    } finally {
      resumingIds.current.delete(record.id);
      setResuming(new Set(resumingIds.current));
    }
  }, [actions]);
  const onForget = useCallback(async (record: AgentSessionRecord, button: HTMLButtonElement, message: string) => {
    if (forgettingIds.current.has(record.id) || resumingIds.current.has(record.id)) return;
    if (!window.confirm(message)) return;
    forgettingIds.current.add(record.id);
    setForgetting(new Set(forgettingIds.current));
    // 검색으로 순서가 바뀌어도 행을 다시 그리지 않도록 제거할 때만 현재 위치를 구한다.
    const buttons = dialogRef.current?.querySelectorAll(".agent-session-forget");
    const at = buttons ? Array.from(buttons).indexOf(button) : null;
    try {
      // 제거 실패 후 수동 새로고침에 이전 행의 초점 위치가 적용되지 않도록 한다.
      await actions.forget(record, () => { forgottenAt.current = at; });
    } finally {
      forgettingIds.current.delete(record.id);
      setForgetting(new Set(forgettingIds.current));
    }
  }, [actions]);
  useEffect(() => {
    const at = forgottenAt.current;
    // 새로 고침으로 초점이 있던 행이 사라져도 검색칸에서 방향키로 나머지 행을 탐색할 수 있다.
    if (at === null && state.status === "ready" && scoped.length > 0 && document.activeElement === document.body) {
      searchRef.current?.focus();
      return;
    }
    if (at === null) {
      // 새로 고치는 동안 초점을 옮긴 행이나 검색칸이 빈 결과로 사라진 경우.
      if (state.status === "ready" && scoped.length === 0 && document.activeElement === document.body) {
        refreshRef.current?.focus();
      }
      return;
    }
    if (state.status !== "loading") forgottenAt.current = null;
    const dialog = dialogRef.current;
    if (!dialog || dialog.contains(document.activeElement)) return;
    if (state.status === "loading") {
      // 제거한 행이 사라진 동안만 안내에 초점을 두고, 응답이 오면 다시 이동한다.
      document.getElementById(id + "-loading")?.focus();
      return;
    }
    if (state.status === "error" && refreshRef.current) {
      refreshRef.current.focus();
      return;
    }
    const rows = dialog.querySelectorAll(".agent-session-row");
    const next = rows[Math.min(at, rows.length - 1)]?.querySelector<HTMLElement>(".agent-session-forget:not(:disabled)")
      // 다음 행이 재개 중이거나 검색 결과가 비었다면 검색창에서 탐색을 이어간다.
      ?? searchRef.current
      ?? dialog.querySelector<HTMLElement>(".agent-session-close");
    next?.focus();
  }, [state, id, scoped.length]);

  return (
    <div
      ref={dialogRef}
      className="agent-sessions-dialog"
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if ((e.key === "ArrowDown" || e.key === "ArrowUp") &&
            !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          // 결과를 훑을 때 제거 버튼에 초점이 가지 않도록 이동·재개만 순회한다.
          const actions = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(
            ".agent-session-actions button:not(.agent-session-forget)",
          )).filter(button => button === e.target || (!button.disabled && button.getAttribute("aria-disabled") !== "true"));
          const index = actions.findIndex(button => button === e.target);
          if (index < 0 && e.target !== searchRef.current) return;
          const next = e.key === "ArrowDown" ? actions[index + 1]
            : index === 0 ? searchRef.current : actions[index - 1];
          if (!next) return;
          e.preventDefault();
          next.focus();
        } else if (e.key === "Escape") {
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
      {state.status === "loading" ? <p id={id + "-loading"} tabIndex={-1} className="muted" role="status">{t("agentSessions.loading")}</p> : null}
      {state.status === "error" ? (
        <p id={id + "-error"} className="muted" role="alert">
          {t(scoped.length ? "agentSessions.refreshFailed" : "agentSessions.error")}
        </p>
      ) : null}
      {(scoped.length > 0 || (state.status === "loading" && state.keepSearch)) && <input ref={searchRef} type="search" className="palette-input" autoComplete="off"
        aria-label={t("agentSessions.filter")} placeholder={t("agentSessions.filter")}
        aria-describedby={state.status === "loading" ? id + "-loading" : [
          state.status === "error" && id + "-error",
          !records.length && id + "-no-matches",
        ].filter(Boolean).join(" ") || undefined}
        value={query} onChange={event => setQuery(event.currentTarget.value)} />}
      {scoped.length > 0 && !records.length && <>
        {state.status !== "loading" && <p id={id + "-no-matches"} className="muted" role="status">{t("agentSessions.noMatches")}</p>}
        <button type="button" onClick={() => {
          setQuery("");
          searchRef.current?.focus();
        }}>{t("library.clearSearch")}</button>
      </>}
      {state.status === "ready" && scoped.length === 0 ? (
        <>
          <p id={id + "-empty"} className="muted" role="status">{t(cwd ? "agentSessions.emptyFolder" : "agentSessions.empty")}</p>
          {cwd ? <button type="button" onClick={() => {
            document.getElementById(id + "-folder")?.focus();
            setQuery("");
            setFolderOnly(false);
          }}>{t("agentSessions.showAllFolders")}</button> : null}
        </>
      ) : null}
      {records.length > 0 ? (
        <ul className="agent-session-list" id={id + "-list"} aria-labelledby="agent-sessions-title">
          <SessionClock.Provider value={now}>
            {records.map(record => (
              <AgentSessionRow
                key={record.id}
                record={record}
                duplicateLabel={duplicateLabelIds.has(record.id)}
                actions={actions}
                forgetting={forgetting.has(record.id)}
                resuming={resuming.has(record.id)}
                onResume={onResume}
                onForget={onForget}
              />
            ))}
          </SessionClock.Provider>
        </ul>
      ) : null}
      {actionError ? <p className="muted" role="alert">{actionError}</p> : null}
      <div className="modal-actions">
        {client && (
          <button
            ref={refreshRef}
            type="button"
            aria-disabled={state.status === "loading" || undefined}
            aria-describedby={state.status !== "ready" ? id + "-" + state.status : scoped.length === 0 ? id + "-empty" : undefined}
            onClick={() => {
              if (state.status === "loading") return;
              setActionError(null);
              refreshRows.current = state.records;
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

// 30초마다 행 전체를 다시 그리지 않고 시각 표시만 공유 타이머를 구독한다.
function SessionTime({ at }: { at: string }): JSX.Element {
  const now = useContext(SessionClock);
  return <span className="agent-session-at" title={at}>{relativeTimeText(at, now)}</span>;
}

const AgentSessionRow = memo(function AgentSessionRow(props: {
  record: AgentSessionRecord;
  duplicateLabel: boolean;
  actions: ReturnType<typeof agentSessionActions>;
  forgetting: boolean;
  resuming: boolean;
  onResume: (record: AgentSessionRecord) => Promise<void>;
  onForget: (record: AgentSessionRecord, button: HTMLButtonElement, message: string) => Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const { record, actions, forgetting, resuming, onResume, onForget } = props;
  const homeDir = useWorkbenchStore((s) => s.homeDir);
  const label = sessionDisplayLabel(record.title, record.agent_session_id);
  const agent = agentDisplayName(record.agent);
  const path = abbreviateHome(record.cwd, homeDir);
  const actionLabel = props.duplicateLabel
    ? `${label} · ${agent} · ${path} · ${record.agent_session_id}` : label;
  // 재개 인자를 만들 수 있을 때만 누를 수 있다 — 에이전트 종류와 세션 id의
  // 안전성(isSafeSessionId) 둘 다 resumeInfoFrom이 판정한다.
  const resumable = !record.active && resumeInfoFrom(record) !== null;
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
      <span className="agent-session-agent">{agent}</span>
      <span className="agent-session-label" title={record.agent_session_id}>{label}</span>
      <span className="agent-session-cwd" title={record.cwd}>{path}</span>
      <SessionTime at={record.last_seen_at} />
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
            aria-label={t("agentSessions.gotoAria", { label: actionLabel })}
            title={record.pty_session_id ? undefined : t("agentSessions.gotoUnavailable")}
            onClick={() => actions.focus(record)}
          >
            {t("agentSessions.goto")}
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={!resumable || forgetting}
            aria-label={t("agentSessions.resumeAria", { label: actionLabel })}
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
          disabled={resuming}
          aria-label={t("agentSessions.forgetAria", { label: actionLabel })}
          aria-disabled={forgetting || undefined}
          aria-busy={forgetting || undefined}
          onKeyDown={event => {
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}
          onClick={event => void onForget(record, event.currentTarget, t("agentSessions.confirmForget", { label: actionLabel }))}
        >
          {t("agentSessions.forget")}
        </button>
      </span>
    </li>
  );
});
