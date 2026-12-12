/**
 * Modals: 명령 팔레트(Ctrl/Cmd+Shift+P), 관리 실행, 시작 터미널 선택,
 * 알림. modal이 열려 있으면 앱 단축키가 차단된다
 * (shortcuts.ts modalOpen).
 */

import { runOnTerminalPage } from "./layoutPage";
import { AboutDialog } from "./AboutDialog";
import { navigableMenuIndexes } from "./ActionMenu";
import { usePreferences } from "../store/preferences";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useController } from "./controllerContext";
import { pasteTooLargeText } from "../features/monitor/statusStrings";
import { PASTE_MAX_BYTES } from "../features/security/paste";
import { ManagedRunDialog as ManagedRunDialogFeature } from "../features/workloads/ManagedRunDialog";
import type { SessionSearchResult } from "../generated/SessionSearchResult";
import { HandoffDialog } from "../features/terminal/HandoffDialog";
import { ShellSelectDialog } from "../features/terminal/ShellSelectDialog";
import { AgentSessionsDialog } from "../features/agentSessions/AgentSessionsDialog";
import { AgentIcon } from "../features/terminal/AgentIcon";
import { workloadListAgent, workloadListTitle } from "../features/workloads/workloadTitle";
import { MoveTargetDialog } from "./MoveTargetDialog";
import { RegroupDialog } from "./RegroupDialog";
import { useShellProfileStore } from "../stores/shellProfileStore";
import { profileDisplayLabel } from "../features/terminal/shellProfiles";
import { useI18n } from "../i18n";
import type { Platform } from "../features/terminal/shortcuts";
import { PLAIN_SEARCH, type SearchFlags } from "../features/terminal/terminalSearch";
import { focusedRepositoryHint, openMissionCreate } from "../features/missions/entry";
import { missionEntryState } from "../features/missions/capability";
import { openMissionList } from "../features/missions/entryPoints";
import { MissionList } from "../features/missions/MissionList";

/**
 * 팔레트 명령 하나. run의 반환 타입을 고정한다 — 배열 원소 형이 섞이면(비활성 항목) 추론이
 * 순환해 TS7023이 난다.
 */
export interface PaletteCommand {
  label: string;
  run: () => void;
  disabled?: boolean;
  disabledReason?: string | undefined;
  /** 라벨에 없지만 찾을 법한 낱말(한/영). */
  keywords?: readonly string[];
}

/** AI 작업 명령의 검색어 — "미션"·"agent"·"팀"으로 찾아도 나온다. */
export const MISSION_PALETTE_KEYWORDS: readonly string[] = ["mission", "미션", "agent", "에이전트", "team", "팀", "AI", "AI 작업"];

/** 팔레트 검색: 라벨 또는 검색어에 질의가 들어 있으면(대소문자 무시·앞뒤 공백 무시). */
export function paletteCommandMatches(command: Pick<PaletteCommand, "label" | "keywords">, query: string): boolean {
  // 낱말마다 따로 찾는다 — 통째로 찾으면 "탭 이동"이 조사·어순 때문에 "탭을 왼쪽으로 이동"을 못 찾았다.
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const texts = [command.label, ...(command.keywords ?? [])].map((text) => text.toLowerCase());
  return words.every((word) => texts.some((text) => text.includes(word)));
}

const MODAL_TAB_STOPS = [
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "a[href]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

type TabKeyEvent = Pick<globalThis.KeyboardEvent, "key" | "shiftKey" | "defaultPrevented" | "preventDefault">;

/**
 * 모달의 양 끝에서는 Tab이 뒤의 터미널로 빠지지 않고 안의 컨트롤을 순환한다. 초점이 밖(body 포함)이면
 * 마지막으로 누른 컨트롤(`pointed`)의 다음 — Shift면 앞 — 으로 들어오고, 누른 곳이 컨트롤이 아니면 첫·끝으로 온다.
 */
function keepTabInModal(event: TabKeyEvent, dialog: HTMLElement, pointed: Element | null = null): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(MODAL_TAB_STOPS))
    .filter(control => control.tabIndex >= 0 && !control.hidden && control.getAttribute("aria-hidden") !== "true");
  if (controls.length === 0) {
    event.preventDefault();
    return;
  }
  const count = controls.length;
  const first = controls[0];
  const last = controls[count - 1];
  const active = document.activeElement;
  // Tab을 대신하는 이동이라 링을 보인다 — WebKit은 그냥 focus()면 직전 마우스 조작을 따라 링을 감췄다.
  // lib.dom(TS 5.9)에는 아직 focusVisible이 없다.
  const asKeyboard = { focusVisible: true } as FocusOptions;
  if (!active || !dialog.contains(active)) {
    const at = controls.indexOf(pointed as HTMLElement);
    event.preventDefault();
    controls[at < 0 ? (event.shiftKey ? count - 1 : 0) : (at + (event.shiftKey ? count - 1 : 1)) % count].focus(asKeyboard);
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus(asKeyboard);
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus(asKeyboard);
  }
}

/**
 * Esc는 어느 대화상자든 닫는다 — 닫기 단추가 없는 검색·시작 셸 선택도 키보드로 빠져나올 수 있게. 자기 Esc를 둔
 * 대화상자(팔레트는 전파를 끊고, 나머지는 같은 닫기를 한 번 더 부를 뿐)는 그대로 둔다. 한글 후보 창의 Esc(조합
 * 취소)는 입력기의 것이다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
 */
function escapeCloses(key: string, prevented: boolean, native: globalThis.KeyboardEvent): boolean {
  return key === "Escape" && !prevented && !native.isComposing && native.keyCode !== 229;
}

export function ModalHost(props: { platform: Platform }): JSX.Element | null {
  const modal = useWorkbenchStore((s) => s.modal);
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const controller = useController();
  const dialogRef = useRef<HTMLDivElement>(null);
  // 대화상자가 열리면 초점을 안으로 옮긴다 — 터미널 입력 칸에 초점이 남은 채 열리면(붙여넣기
  // 안내 등) Esc·Enter가 뒤의 셸로 간다. 이미 안에 초점이 있으면(autoFocus) 건드리지 않는다.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled), [tabindex]")?.focus();
    }
  }, [modal]);
  // 종료 확인은 Rust 쪽 대기 상태와 짝이라, 바깥 클릭으로 닫아도 취소를 알린다.
  const dismiss =
    modal?.kind === "quit"
      ? () => { if (!controller.quitPending) controller.cancelQuit(); }
      : closeModal;
  // WebKit은 단추·체크박스를 눌러도 초점을 주지 않아 body에 남는다(빈 곳을 누르면 어느 엔진이든) — 그때의 키는
  // 대화상자의 onKeyDown을 거치지 않아 Tab은 뒤의 화면(상태 막대 단추)이나 body로 빠지고 Esc는 닫지 못했다.
  // 대화상자 밖에서 눌린 Tab·Esc도 여기서 같은 규칙으로 다룬다.
  const pointedRef = useRef<Element | null>(null);
  useEffect(() => {
    if (!modal) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog || dialog.contains(event.target as Node)) return;
      keepTabInModal(event, dialog, pointedRef.current);
      // 종료 확인도 여기서 닫는다 — 안의 Esc를 받는 QuitDialog에 오지 않았고, dismiss가 진행 중이면 취소하지 않는다.
      if (!escapeCloses(event.key, event.defaultPrevented, event)) return;
      event.preventDefault();
      dismiss();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [modal, dismiss]);
  if (!modal) return null;
  return (
    <div className={`modal-backdrop${modal.kind === "quit" || modal.kind === "about" ? " quit-backdrop" : ""}`} role="presentation" onMouseDown={dismiss}>
      <div
        ref={dialogRef}
        data-kind={modal.kind}
        className={`modal${modal.kind === "quit" ? " quit-modal" : modal.kind === "about" ? " about-modal" : ""}`}
        role="dialog"
        aria-labelledby={modal.kind === "memory-diagnostics" ? "memory-diagnostics-title" :
          modal.kind === "handoff" ? "handoff-title" : modal.kind === "quit" ? "quit-title" : modal.kind === "about" ? "about-title" : modal.kind === "mission-list" ? "mission-list-title" : modal.kind === "regroup" ? "regroup-title" : modal.kind === "search" ? "search-title" : undefined}
        aria-describedby={modal.kind === "quit" ? "quit-description" : modal.kind === "regroup" ? "regroup-description" : undefined}
        aria-modal="true"
        onMouseDown={(e) => {
          e.stopPropagation();
          pointedRef.current = (e.target as Element).closest(MODAL_TAB_STOPS);
        }}
        onKeyDown={(event) => {
          keepTabInModal(event, event.currentTarget);
          // 종료 확인은 QuitDialog가 자기 Esc(진행 중에는 무시)를 둔다.
          if (modal.kind === "quit" || !escapeCloses(event.key, event.defaultPrevented, event.nativeEvent)) return;
          event.preventDefault();
          dismiss();
        }}
      >
        {modal.kind === "close-panes" ? <ClosePanesDialog {...modal} /> : null}
        {modal.kind === "about" ? <AboutDialog version={modal.version} onClose={closeModal} /> : null}
        {modal.kind === "memory-diagnostics" ? <MemoryDiagnosticsDialog report={modal.report} onClose={closeModal} /> : null}
        {modal.kind === "quit" ? <QuitDialog sessions={modal.sessions} /> : null}
        {modal.kind === "palette" ? <Palette /> : null}
        {modal.kind === "search" ? <SearchDialog /> : null}
        {modal.kind === "handoff" ? <HandoffDialog key={JSON.stringify([modal.source.sessionId, modal.automationRuleId])} source={modal.source} automationRuleId={modal.automationRuleId} /> : null}
        {modal.kind === "managed-run" ? <ManagedRunDialogFeature /> : null}
        {modal.kind === "shell-select" ? <ShellSelectModal platform={props.platform} /> : null}
        {modal.kind === "agent-sessions" ? <AgentSessionsDialog /> : null}
        {modal.kind === "resume-agents" ? <ResumeAgentsDialog workloadIds={modal.workloadIds} /> : null}
        {/* 재배치(04-ui §2-5): pane 이동과 탭 합치기는 같은 "대상 탭 고르기" 화면이다. */}
        {modal.kind === "move-pane" || modal.kind === "merge-tab" ? <MoveTargetDialog modal={modal} /> : null}
        {modal.kind === "regroup" ? <RegroupDialog plan={modal.plan} /> : null}
        {modal.kind === "mission-list" ? <MissionList onClose={closeModal} /> : null}
        {modal.kind === "notice" ? (
          <NoticeDialog message={modal.kind === "notice" ? modal.message : ""} />
        ) : null}
      </div>
    </div>
  );
}

/** 시작 터미널 선택: 고르면 그 셸로 전체 창 pane 1개 + (체크 시) 기본 저장. */
function ShellSelectModal(props: { platform: Platform }): JSX.Element {
  const controller = useController();
  const { t } = useI18n();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  return (
    <ShellSelectDialog
      platform={props.platform}
      onPick={(profile, saveDefault) => {
        closeModal();
        if (saveDefault) useShellProfileStore.getState().setDefault(profile.id);
        controller.newTerminal({
          program: profile.program,
          argv: profile.argv,
          label: profileDisplayLabel(profile, t),
        });
      }}
    />
  );
}

function Palette(): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const toggleQueueDrawer = useWorkbenchStore((s) => s.toggleQueueDrawer);
  const setGraphDrawer = useWorkbenchStore((s) => s.setGraphDrawer);
  const openModal = useWorkbenchStore((s) => s.openModal);
  const startTabRename = useWorkbenchStore((s) => s.startTabRename);
  const activeTabId = useWorkbenchStore((s) => s.activeTabId);
  const focusedLeafId = useWorkbenchStore((s) => s.focusedLeafId);
  const missionProtocol = useWorkbenchStore((s) => s.missionProtocol);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  // 데몬이 mission_protocol을 선언하지 않으면 AI 작업 명령은 비활성 + 사유(개발 빌드),
  // 프로덕션 빌드에서는 숨긴다. 데몬이 앱보다 새로우면 앱 업데이트를 안내한다.
  const missionEntry = missionEntryState(missionProtocol);
  const missionReason = missionEntry.reasonKey ? t(missionEntry.reasonKey) : undefined;

  const commands = useMemo<PaletteCommand[]>(
    () => [
      { label: t("palette.splitRow"), run: () => controller.dispatchShortcut("split-row"),
        keywords: ["split", "pane", "terminal", "분할", "터미널", "좌우", "side", "left", "right", "vertical"] },
      { label: t("palette.splitColumn"), run: () => controller.dispatchShortcut("split-column"),
        keywords: ["split", "pane", "terminal", "분할", "터미널", "상하", "stacked", "top", "bottom", "horizontal"] },
      { label: t("palette.closePane"), run: () => controller.dispatchShortcut("close-pane") },
      { label: t("palette.paste"), run: runOnTerminalPage(() => controller.dispatchShortcut("paste")) },
      { label: t("palette.search"), run: runOnTerminalPage(() => openModal({ kind: "search" })) },
      { label: t("palette.managedRun"), run: () => openModal({ kind: "managed-run" }) },
      { label: t("palette.agentSessions"), run: () => openModal({ kind: "agent-sessions" }) },
      {
        label: t("palette.automation"),
        // 대상은 화면에서 고른다 — 패널 메뉴와 달리 여기는 초점 pane 기본값만 준다.
        run: () => useWorkbenchStore.getState().openAutomation(focusedLeafId),
        keywords: [
          "automation", "자동", "auto", "input", "입력", "loop", "반복", "repeat", "continue", "계속",
          "idle", "무출력", "schedule", "예약", "timer", "타이머", "cron", "command", "명령",
        ],
      },
      { label: t("palette.nextAwaiting"), run: () => controller.dispatchShortcut("next-awaiting") },
      { label: t("palette.resumeAll"), run: () => controller.dispatchShortcut("resume-all") },
      ...(missionEntry.hidden
        ? []
        : [
            {
              label: t("palette.missionNew"),
              // 팔레트를 연 자리(보고 있는 터미널)의 저장소를 채워 연다.
              run: () => openMissionCreate(focusedRepositoryHint(useWorkbenchStore.getState())),
              disabled: !missionEntry.enabled,
              disabledReason: missionEntry.enabled ? t("missions.newMission.hint") : missionReason,
              keywords: MISSION_PALETTE_KEYWORDS,
            },
            {
              label: t("palette.missionList"),
              run: () => openMissionList(),
              disabled: !missionEntry.enabled,
              disabledReason: missionEntry.enabled ? undefined : missionReason,
              keywords: MISSION_PALETTE_KEYWORDS,
            },
            {
              label: t("palette.missionSettings"),
              run: () => useWorkbenchStore.getState().openSettings("missions"),
              keywords: [...MISSION_PALETTE_KEYWORDS, "settings", "설정", "빠른 설정", "quick setup"],
            },
            {
              label: t("palette.missionGuide"),
              run: () => useWorkbenchStore.getState().openSettings("missions"),
              keywords: [...MISSION_PALETTE_KEYWORDS, "guide", "help", "사용법", "도움말"],
            },
          ]),
      { label: t("palette.openQueue"), run: runOnTerminalPage(() => toggleQueueDrawer(true)) },
      { label: t("palette.openGraph"), run: runOnTerminalPage(() => setGraphDrawer(true)) },
      { label: t("palette.newTab"), run: () => controller.newTab() },
      {
        label: t("palette.renameTab"),
        // 붙여넣기·찾기·탭 이름·패널은 터미널 화면의 일이다 — 배치 편집에서 고르면 먼저 돌아간다.
        run: runOnTerminalPage(() => {
          if (activeTabId) startTabRename(activeTabId);
        }),
      },
      // 재배치(04-ui §2-5) — 초점 창·활성 탭이 없으면 할 일이 없다(조용히 넘어간다).
      {
        label: t("palette.detachPane"),
        run: () => {
          if (focusedLeafId) controller.detachPaneToNewTab(focusedLeafId);
        },
      },
      {
        label: t("palette.movePane"),
        run: () => {
          if (focusedLeafId) openModal({ kind: "move-pane", leafId: focusedLeafId });
        },
      },
      {
        label: t("palette.moveTabLeft"),
        run: () => {
          if (activeTabId) controller.moveTab(activeTabId, -1);
        },
      },
      {
        label: t("palette.moveTabRight"),
        run: () => {
          if (activeTabId) controller.moveTab(activeTabId, 1);
        },
      },
      {
        label: t("palette.mergeTab"),
        run: () => {
          if (activeTabId) openModal({ kind: "merge-tab", tabId: activeTabId });
        },
      },
      { label: t("palette.regroup"), run: () => controller.regroupByProject() },
      { label: t("palette.layoutEditor"), run: () => useWorkbenchStore.getState().setPage("layout") },
      { label: t("palette.broadcast"), run: () => controller.toggleBroadcast() },
      { label: t("palette.memoryDiagnostics"), run: () => controller.copyMemoryDiagnostics() },
      { label: t("palette.quit"), run: () => controller.requestQuit() },
    ],
    // t는 언어가 바뀌면 새로 바인딩돼 라벨도 다시 계산된다.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- missionEntry는 protocol에서 파생된다.
    [controller, openModal, toggleQueueDrawer, setGraphDrawer, startTabRename, activeTabId, focusedLeafId, t, missionProtocol],
  );

  const filtered = commands.filter((c) => paletteCommandMatches(c, query));
  const enabled = navigableMenuIndexes(filtered);
  const position = Math.max(0, enabled.indexOf(selected));
  const activeIndex = enabled[position] ?? -1;
  const reveal = (index: number) => {
    listRef.current?.children[index]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };
  const moveSelection = (step: 1 | -1) => {
    const next = enabled[position + step] ?? activeIndex;
    if (next < 0) return;
    setSelected(next);
    reveal(next);
  };
  const runCommand = (index: number): void => {
    const command = filtered[index];
    if (!command || command.disabled) return;
    closeModal();
    command.run();
  };
  const handlePaletteKey = (event: KeyboardEvent<HTMLDivElement>) => {
    // 한글 후보 창의 키는 입력기가 처리한다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeModal();
      return;
    }
    // 결과 버튼에 초점이 있으면 브라우저의 기본 키보드 동작으로 실행한다.
    if (!(event.target instanceof HTMLInputElement)) return;
    switch (event.key) {
      case "ArrowDown":
        moveSelection(1);
        break;
      case "ArrowUp":
        moveSelection(-1);
        break;
      case "Enter":
        runCommand(activeIndex);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="command-palette" onKeyDown={handlePaletteKey}>
      <input
        className="palette-input"
        autoFocus
        placeholder={t("palette.placeholder")}
        value={query}
        aria-label={t("palette.aria")}
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-listbox"
        aria-activedescendant={activeIndex >= 0 ? `palette-option-${activeIndex}` : undefined}
        onChange={(e) => {
          setQuery(e.target.value);
          setSelected(0);
          if (listRef.current) listRef.current.scrollTop = 0;
        }}
      />
      <ul ref={listRef} className="palette-list" id="palette-listbox" role="listbox">
        {filtered.map((cmd, index) => (
          <li
            key={cmd.label}
            role="option"
            aria-selected={index === activeIndex}
            aria-disabled={cmd.disabled || undefined}
            id={`palette-option-${index}`}
          >
            <button
              type="button"
              className={index === activeIndex ? "palette-selected" : undefined}
              disabled={cmd.disabled}
              title={cmd.disabledReason}
              onMouseMove={() => { if (!cmd.disabled) setSelected(index); }}
              onClick={() => runCommand(index)}
            >
              {cmd.label}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

type SearchFeedback =
  | { kind: "pending" }
  | { kind: "message"; key: "search.found" | "search.none" | "search.journal.failed" | "search.invalidRegex" }
  | { kind: "position"; index: number; count: number }
  | { kind: "results"; result: SessionSearchResult };

/** 대소문자 구분·정규식은 앱이 켜져 있는 동안 기억한다(다시 열어도 그대로 — VS Code 찾기와 같다). */
let lastSearchFlags: SearchFlags = PLAIN_SEARCH;

function SearchDialog(): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"scrollback" | "journal">("scrollback");
  const [flags, setFlags] = useState<SearchFlags>(lastSearchFlags);
  const [feedback, setFeedback] = useState<SearchFeedback | null>(null);
  // 지금 일치가 대화상자 밑에 깔리면 화면 반대쪽(위↔아래)으로 비켜 선다 — 그대로면 "1개 중 1번째"만 보이고 일치는 가려졌다.
  const [below, setBelow] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const journalRequest = useRef<object | null>(null);
  const journalResults = feedback?.kind === "results" ? feedback.result : null;
  const status = feedback?.kind === "pending" ? t("search.journal.searching")
    : feedback?.kind === "message" ? t(feedback.key)
      : feedback?.kind === "position" ? t("search.position", { index: feedback.index, count: feedback.count }) : null;
  // 닫으면 스크롤백에 남긴 일치 항목 강조를 지운다.
  useEffect(() => () => controller.clearSearchHighlights(), [controller]);
  const changeScope = (next: typeof scope) => {
    journalRequest.current = null;
    setScope(next);
    setFeedback(null);
    controller.clearSearchHighlights();
  };
  const changeFlag = (flag: keyof SearchFlags, on: boolean) => {
    const next = { ...flags, [flag]: on };
    lastSearchFlags = next;
    setFlags(next);
    setFeedback(null);
    // 같은 검색어라도 옵션이 바뀌면 지난 강조는 다른 결과다.
    controller.clearSearchHighlights();
  };
  const run = (direction: "next" | "previous") => {
    const { found, index, count, invalidPattern } = controller.searchFocused(query, direction, flags);
    setFeedback(invalidPattern ? { kind: "message", key: "search.invalidRegex" }
      : found && index !== null && count !== null ? { kind: "position", index, count }
        : { kind: "message", key: found ? "search.found" : "search.none" });
    const match = found ? controller.searchMatchRect() : null;
    const box = dialogRef.current?.closest(".modal")?.getBoundingClientRect();
    if (match && box && match.left < box.right && box.left < match.right && match.top < box.bottom && box.top < match.bottom) {
      setBelow((current) => !current);
    }
  };
  const runJournal = async () => {
    const term = query.trim();
    if (!term || journalRequest.current || feedback?.kind === "pending") return;
    const request = { kind: "pending" } as const;
    journalRequest.current = request;
    setFeedback(request);
    let next: SearchFeedback;
    try {
      next = { kind: "results", result: await controller.searchJournals(term) };
    } catch {
      next = { kind: "message", key: "search.journal.failed" };
    }
    // 같은 검색어로 돌아왔더라도 지금 화면이 기다리는 요청에만 응답한다.
    setFeedback((current) => current === request ? next : current);
    if (journalRequest.current === request) journalRequest.current = null;
  };
  return (
    <div ref={dialogRef} className={`search-dialog${below ? " below" : ""}`}>
      <h2 id="search-title">{t("search.title")}</h2>
      <p className="muted">{t(scope === "journal" ? "search.journal.hint" : "search.hint")}</p>
      <input
        autoFocus
        className="palette-input"
        value={query}
        placeholder={t("search.placeholder")}
        aria-label={t("search.aria")}
        aria-invalid={feedback?.kind === "message" && feedback.key === "search.invalidRegex" ? true : undefined}
        onChange={(e) => {
          journalRequest.current = null;
          setQuery(e.target.value);
          setFeedback(null);
          // 바뀐 검색어에 지난 검색어의 강조가 남지 않게 한다.
          controller.clearSearchHighlights();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            if (scope === "journal") void runJournal();
            else run(e.shiftKey ? "previous" : "next");
          }
        }}
      />
      <div className="search-scope" role="radiogroup" aria-label={t("search.scope.aria")}>
        <label>
          <input
            type="radio"
            name="search-scope"
            checked={scope === "scrollback"}
            onChange={() => changeScope("scrollback")}
          />
          {t("search.scope.scrollback")}
        </label>
        <label>
          <input
            type="radio"
            name="search-scope"
            checked={scope === "journal"}
            onChange={() => changeScope("journal")}
          />
          {t("search.scope.journal")}
        </label>
      </div>
      {scope === "scrollback" ? (
        <div className="search-scope" role="group" aria-label={t("search.option.aria")}>
          <label>
            <input type="checkbox" checked={flags.caseSensitive} onChange={(e) => changeFlag("caseSensitive", e.target.checked)} />
            {t("search.option.caseSensitive")}
          </label>
          <label>
            <input type="checkbox" checked={flags.regex} onChange={(e) => changeFlag("regex", e.target.checked)} />
            {t("search.option.regex")}
          </label>
        </div>
      ) : null}
      <div className="modal-actions">
        {scope === "scrollback" ? (
          <>
            <button type="button" onClick={() => run("previous")}>
              {t("search.prev")}
            </button>
            <button type="button" onClick={() => run("next")}>
              {t("search.next")}
            </button>
          </>
        ) : (
          <button type="button" onClick={() => void runJournal()} disabled={!query.trim() || feedback?.kind === "pending"}>
            {t("search.journal.run")}
          </button>
        )}
      </div>
      {status ? <p className="muted" role="status">{status}</p> : null}
      {scope === "journal" && journalResults ? <JournalSearchResults result={journalResults} /> : null}
    </div>
  );
}

function JournalSearchResults({ result }: { result: SessionSearchResult }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const id = useId();
  const openSessions = useWorkbenchStore(useShallow((s) => new Set(Object.values(s.panes).map((pane) => pane.sessionId))));
  return (
    <div className="search-journal-results">
      {result.matches.length === 0 ? <p className="muted" role="status">{t("search.none")}</p> : (
        <ul>
          {result.matches.map((match, index) => {
            const lineId = `${id}-line-${index}`;
            const excerpt = (
              <>
                <span className="search-journal-session" title={match.session_id}>{match.session_id.slice(0, 8)}</span>
                <span className="search-journal-line" id={lineId}>{match.line}</span>
              </>
            );
            return (
              <li key={`${match.session_id}:${match.seq}`}>
                {openSessions.has(match.session_id) ? (
                  <button type="button" className="search-journal-excerpt" title={t("search.journal.goto")}
                    tabIndex={0} onClick={() => { if (controller.focusSessionPane(match.session_id)) closeModal(); }}>
                    {excerpt}
                  </button>
                ) : <div className="search-journal-excerpt">{excerpt}</div>}
                <button type="button" tabIndex={0} aria-describedby={lineId} onClick={() => void controller.copyText(match.line)}>
                  {t("search.journal.copyExcerpt")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {result.truncated ? <p className="muted">{t("search.journal.truncated")}</p> : null}
    </div>
  );
}

function MemoryDiagnosticsDialog({ report, onClose }: { report: string; onClose: () => void }): JSX.Element {
  const { t } = useI18n();
  return (
    <div className="notice-dialog">
      <h2 id="memory-diagnostics-title">{t("diagnostics.memory.title")}</h2>
      <p id="memory-diagnostics-copy-hint">{t("diagnostics.memory.manualCopy")}</p>
      <textarea
        className="palette-input"
        rows={8}
        aria-labelledby="memory-diagnostics-title"
        aria-describedby="memory-diagnostics-copy-hint"
        value={report}
        readOnly
        autoFocus
        onFocus={event => event.currentTarget.select()}
      />
      <div className="modal-actions">
        <button type="button" tabIndex={0} onClick={onClose}>{t("notice.confirm")}</button>
      </div>
    </div>
  );
}

function NoticeDialog(props: { message: string }): JSX.Element {
  const { t } = useI18n();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  return (
    <div className="notice-dialog" role="alert">
      <p>{props.message || pasteTooLargeText(PASTE_MAX_BYTES)}</p>
      <div className="modal-actions">
        <button type="button" onClick={closeModal}>
          {t("notice.confirm")}
        </button>
      </div>
    </div>
  );
}

/**
 * 앱 종료 확인(트레이 종료·앱 메뉴 Quit·팔레트): 터미널은 분리 데몬이 소유
 * 하므로 "유지하고 종료"와 "터미널도 종료"가 다른 결과다. "다시 묻지 않기"는
 * 고른 쪽을 설정(quitBehavior)에 남긴다 — 설정 > 터미널에서 되돌릴 수 있다.
 */
function QuitDialog({ sessions }: { sessions: number }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState<"keep" | "terminate" | null>(null);
  const decide = (terminate: boolean) => {
    if (busy) return;
    setBusy(terminate ? "terminate" : "keep");
    void controller.confirmQuit(terminate, { remember }).finally(() => setBusy(null));
  };
  return (
    <div
      className="quit-dialog"
      aria-busy={busy !== null}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) controller.cancelQuit();
        if (e.key === "Tab") {
          const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)"));
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }
      }}
    >
      <header className="quit-header">
        <span className="quit-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <path d="m7 9 3 3-3 3m6 0h4" />
          </svg>
        </span>
        <span className="quit-count"><span aria-hidden="true" />{t("quit.running", { n: sessions })}</span>
      </header>
      <h2 id="quit-title">{t("quit.title")}</h2>
      <p id="quit-description" className="quit-description">{t("quit.description", { n: sessions })}</p>
      <div className="quit-choices">
        <button className="quit-choice" type="button" disabled={busy !== null} onClick={() => decide(false)}>
          <span className="quit-choice-copy">
            <strong>{t("quit.keep")}</strong>
            <span>{t("quit.keepHint")}</span>
          </span>
          <span className="quit-choice-arrow" aria-hidden="true">→</span>
        </button>
        <button className="quit-choice quit-choice-danger" type="button" disabled={busy !== null} onClick={() => decide(true)}>
          <span className="quit-choice-copy">
            <strong>{busy === "terminate" ? t("quit.terminating") : t("quit.terminate")}</strong>
            <span>{t("quit.terminateHint")}</span>
          </span>
          <span className="quit-choice-arrow" aria-hidden="true">{busy === "terminate" ? "…" : "→"}</span>
        </button>
      </div>
      <footer className="quit-footer">
        <label className="quit-remember">
          <input type="checkbox" checked={remember} disabled={busy !== null} onChange={(e) => setRemember(e.target.checked)} />
          <span>{t("quit.remember")}</span>
        </label>
        <button className="quit-cancel" type="button" autoFocus disabled={busy !== null} onClick={() => controller.cancelQuit()}>
          {t("quit.cancel")}
        </button>
      </footer>
    </div>
  );
}

/**
 * 끝난 에이전트 대화 일괄 재개 확인(대기열 "모두 재개"). 프로세스를 한 번에
 * 여러 개 띄우므로 개수와 대상 이름을 보이고 확인을 받는다 — 확인 없는
 * 자동 재실행은 하지 않는다(04-ui §7 "자동 재실행하지 않았습니다").
 */
function ResumeAgentsDialog({ workloadIds }: { workloadIds: string[] }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const cancelButton = useRef<HTMLButtonElement>(null);
  const resumeButton = useRef<HTMLButtonElement>(null);
  const workloadById = useWorkbenchStore((s) => s.workloadById);
  const panes = useWorkbenchStore((s) => s.panes);
  const workloadMemory = useWorkbenchStore((s) => s.workloadMemory);
  // 대화상자를 연 시점의 대상 그대로 — 여는 사이 목록이 바뀌어도 보인 것만 재개한다.
  const names = workloadIds.map((id) => {
    const workload = workloadById.get(id);
    return {
      id,
      title: workload ? workloadListTitle(workload, panes, workloadMemory) : id.slice(0, 8),
      agent: workload ? workloadListAgent(workload, workloadMemory) : null,
    };
  });
  const start = (): void => {
    useWorkbenchStore.getState().closeModal();
    void controller.resumeAgentWorkloads(workloadIds);
  };
  return (
    <div className="close-panes-dialog">
      <h2>{t("queue.resumeAll.title")}</h2>
      <p>{t("queue.resumeAll.description", { n: workloadIds.length })}</p>
      <ul className="resume-agents-list">
        {names.map((entry) => (
          <li key={entry.id}>
            {entry.agent ? <AgentIcon agent={entry.agent} /> : null}
            {entry.title}
          </li>
        ))}
      </ul>
      <div className="overlay-actions" onKeyDown={event => {
        if (event.key !== "Tab" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
        // 이 확인창에는 두 동작만 있어 Tab과 Shift+Tab 모두 반대쪽 버튼으로 간다.
        event.preventDefault();
        const next = event.target === cancelButton.current ? resumeButton : cancelButton;
        next.current?.focus();
      }}>
        <button ref={cancelButton} type="button" autoFocus onClick={() => useWorkbenchStore.getState().closeModal()}>
          {t("terminal.close.cancel")}
        </button>
        <button ref={resumeButton} type="button" onClick={start}>
          {t("queue.resumeAll.confirm")}
        </button>
      </div>
    </div>
  );
}

function ClosePanesDialog({
  leafIds,
  tabId,
  closeAllTabs = false,
}: {
  leafIds: string[];
  tabId?: string;
  closeAllTabs?: boolean;
}): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const [remember, setRemember] = useState(false);
  const close = (terminate: boolean) => {
    if (!closeAllTabs && terminate && remember) usePreferences.getState().setTerminateOnClose(true);
    useWorkbenchStore.getState().closeModal();
    void controller.confirmClosePanes(leafIds, terminate, tabId, closeAllTabs);
  };
  return <div className="close-panes-dialog">
    <h2>{t(closeAllTabs ? "terminal.closeAll.title" : "terminal.close.title")}</h2>
    <p>{t(closeAllTabs ? "terminal.closeAll.description" : "terminal.close.description", { n: leafIds.length })}</p>
    {!closeAllTabs ? <label><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> {t("terminal.close.remember")}</label> : null}
    <div className="overlay-actions">
      <button type="button" autoFocus onClick={() => useWorkbenchStore.getState().closeModal()}>{t("terminal.close.cancel")}</button>
      <button type="button" disabled={!closeAllTabs && remember} onClick={() => close(false)}>{t(closeAllTabs ? "terminal.closeAll.detach" : "terminal.close.detach")}</button>
      <button type="button" onClick={() => close(true)}>{t(closeAllTabs ? "terminal.closeAll.terminate" : "terminal.close.terminate")}</button>
    </div>
  </div>;
}
