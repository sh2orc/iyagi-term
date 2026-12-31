/**
 * Modals: 명령 팔레트(Ctrl/Cmd+K), 관리 실행, 시작 터미널 선택,
 * 알림. modal이 열려 있으면 앱 단축키가 차단된다
 * (shortcuts.ts modalOpen).
 */

import { CommandEditor, CommandLibrary, LibraryNav, safeCommand, usePaletteSearch, type LibraryView } from "./CommandLibrary";
import { runOnTerminalPage } from "./layoutPage";
import { confirmInputHold, heldPanes, useBroadcastHolds } from "../features/terminal/broadcastDrop";
import { confirmPageNavigation } from "./pageRoutes";
import { pointerMoved } from "./pointerMoved";
import { MODAL_TAB_STOPS, keepTabInModal, modalControls } from "./dialogFocus";
import { ignoreHeldEnter, ignoreSecondClick, isRepeatedPress } from "./confirmGestures";
import { useCompositionKeys } from "./useCompositionKeys";
import { AboutDialog } from "./AboutDialog";
import { navigableMenuIndexes } from "./ActionMenu";
import { usePreferences } from "../store/preferences";
import { lazy, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { ShortcutTable } from "../features/settings/ShortcutTable";
import { closeTargetKey, useWorkbenchStore, type ModalState } from "../store/workbenchStore";
import { useController } from "./controllerContext";
import { normalizeHostId } from "../features/bridge/hostKeys";
import { pasteTooLargeText } from "../features/monitor/statusStrings";
import { PASTE_MAX_BYTES } from "../features/security/paste";
import type { SessionSearchResult } from "../generated/SessionSearchResult";
import { HandoffDialog } from "../features/terminal/HandoffDialog";
import { ShellSelectDialog } from "../features/terminal/ShellSelectDialog";
import { AgentSessionsDialog } from "../features/agentSessions/AgentSessionsDialog";
import { TerminalOverview } from "./TerminalOverview";
import { AgentIcon } from "../features/terminal/AgentIcon";
import { workloadListAgent, workloadListTitle } from "../features/workloads/workloadTitle";
import { MoveTargetDialog } from "./MoveTargetDialog";
import { RegroupDialog } from "./RegroupDialog";
import { useShellProfileStore } from "../stores/shellProfileStore";
import { profileDisplayLabel } from "../features/terminal/shellProfiles";
import { terminalDisplayTitle } from "../features/terminal/shellEnvironment";
import { useI18n } from "../i18n";
import { effectiveBinding, shortcutCharacter, shortcutHint, type KeyBinding, type Platform, type ShortcutAction, type ShortcutOverrides } from "../features/terminal/shortcuts";
import { PLAIN_SEARCH, type SearchFlags } from "../features/terminal/terminalSearch";
import { focusedRepositoryHint, openMissionCreate } from "../features/missions/entry";
import { missionEntryState } from "../features/missions/capability";
import { openMissionFleet, openMissionList, openWorkspaceOffice } from "../features/missions/entryPoints";
import { useAutomationStore } from "../features/automation/automationStore";
import { QuitDraftWarning } from "./QuitDraftWarning";

// 첫 실행의 셸 선택 창에는 프로젝트 편집기, 관리 실행 폼과 작업 목록이 필요하지 않다.
const ProjectDialog = lazy(() => import("./ProjectDialog").then(m => ({ default: m.ProjectDialog })));
const ManagedRunDialogFeature = lazy(() => import("../features/workloads/ManagedRunDialog").then(m => ({ default: m.ManagedRunDialog })));
const MissionList = lazy(() => import("../features/missions/MissionList").then(m => ({ default: m.MissionList })));

/**
 * 팔레트 명령 하나. run의 반환 타입을 고정한다 — 배열 원소 형이 섞이면(비활성 항목) 추론이
 * 순환해 TS7023이 난다.
 */
export interface PaletteCommand {
  resultId?: string;
  keepOpen?: boolean;
  label: string;
  run: () => void;
  disabled?: boolean;
  disabledReason?: string | undefined;
  /** 라벨에 없지만 찾을 법한 낱말(한/영). */
  keywords?: readonly string[];
  /** 이 명령과 같은 앱 단축키 — 있으면 행에 조합을 함께 보여 준다. */
  shortcut?: ShortcutAction;
}

// 앞에 명령이 추가돼도 같은 결과를 선택하고, 이름이 같은 탭과 저장 항목은 구별한다.
function paletteResultKey(command: PaletteCommand): string {
  return command.resultId ?? (command.shortcut ? "shortcut:" + command.shortcut : "command:" + command.label);
}

/** AI 작업 명령의 검색어 — "미션"·"agent"·"팀"으로 찾아도 나온다. */
export const MISSION_PALETTE_KEYWORDS: readonly string[] = ["mission", "미션", "agent", "에이전트", "team", "팀", "AI", "AI 작업"];

// macOS가 만든 한글 폴더 이름(탭 제목)은 자모가 풀린 NFD로 온다 — 입력기 검색어(NFC)와 같은 글자인데 못 찾았다.
const fold = (text: string): string => text.normalize("NFC").toLowerCase();

/** 팔레트 검색: 라벨 또는 검색어에 질의가 들어 있으면(대소문자 무시·앞뒤 공백 무시). */
export function paletteCommandMatches(command: Pick<PaletteCommand, "label" | "keywords">, query: string): boolean {
  // 낱말마다 따로 찾는다 — 통째로 찾으면 "탭 이동"이 조사·어순 때문에 "탭을 왼쪽으로 이동"을 못 찾았다.
  const words = fold(query).split(/\s+/).filter(Boolean);
  const texts = [command.label, ...(command.keywords ?? [])].map(fold);
  return words.every((word) => texts.some((text) => text.includes(word)));
}

/**
 * 팔레트 행에 붙일 단축키 표시. 표시용 조합(⌃⇧⌘F)과 보조기술용 aria-keyshortcuts
 * ("Meta+Shift+F")를 함께 만든다 — kbd가 aria-hidden이라 조합이 접근 이름에 끼지 않는다.
 * 재정의로 조합을 뺀("pass") 명령은 단축키가 없는 명령과 똑같이 보인다.
 */
function paletteShortcut(
  command: Pick<PaletteCommand, "shortcut">,
  platform: Platform,
  overrides?: ShortcutOverrides,
): { hint: string; aria: string } | null {
  if (!command.shortcut) return null;
  const binding = effectiveBinding(command.shortcut, platform, overrides);
  const hint = shortcutHint(command.shortcut, platform, overrides);
  return binding && hint ? { hint, aria: ariaKeyshortcuts(binding) } : null;
}

/** ARIA 규격의 키 이름 — 표시용 힌트의 기호(⌘·⇧)와 달리 낭독기가 읽는 형식이다. */
function ariaShortcutKey(code: string): string {
  return shortcutCharacter(code) ?? code.replace(/^Numpad/, "");
}

function ariaKeyshortcuts(binding: KeyBinding): string {
  const parts: string[] = [];
  if (binding.ctrl) parts.push("Control");
  if (binding.meta) parts.push("Meta");
  if (binding.shift) parts.push("Shift");
  parts.push(ariaShortcutKey(binding.code));
  return parts.join("+");
}

const modalTitles: Partial<Record<ModalState["kind"], string>> = {
  "close-panes": "close-panes-title", "resume-agents": "resume-agents-title",
  "move-pane": "move-target-title", "merge-tab": "move-target-title",
  "managed-run": "managed-run-title", "shell-select": "shell-select-title",
  "agent-sessions": "agent-sessions-title", "shortcut-help": "shortcut-help-title",
  "terminal-overview": "terminal-overview-title",
  "memory-diagnostics": "memory-diagnostics-title", "mission-list": "mission-list-title",
  projects: "projects-title", handoff: "handoff-title", quit: "quit-title",
  about: "about-title", regroup: "regroup-title", search: "search-title",
};

const modalDescriptions: Partial<Record<ModalState["kind"], string>> = {
  about: "about-summary",
  "move-pane": "move-target-hint", "merge-tab": "move-target-hint",
  "shell-select": "shell-select-hint",
  "agent-sessions": "agent-sessions-hint",
  "shortcut-help": "shortcut-help-hint", projects: "projects-hint", handoff: "handoff-folder",
  "memory-diagnostics": "memory-diagnostics-copy-hint", search: "terminal-search-hint",
  quit: "quit-description", regroup: "regroup-description", notice: "notice-message",
  "close-panes": "close-panes-description", "resume-agents": "resume-agents-description",
};

/**
 * Esc는 어느 대화상자든 닫는다 — 닫기 단추가 없는 검색·시작 셸 선택도 키보드로 빠져나올 수 있게. 자기 Esc를 둔
 * 대화상자(팔레트는 전파를 끊고, 나머지는 같은 닫기를 한 번 더 부를 뿐)는 그대로 둔다. 한글 후보 창의 Esc(조합
 * 취소)는 입력기의 것이다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
 */
function escapeCloses(key: string, prevented: boolean, native: globalThis.KeyboardEvent): boolean {
  return key === "Escape" && !prevented && !native.repeat && !native.isComposing && native.keyCode !== 229;
}

export function ModalHost(props: { platform: Platform; restoring?: boolean; onRetryRestore?: () => void }): JSX.Element | null {
  const modal = useWorkbenchStore((s) => s.modal);
  const listTabId = useWorkbenchStore(s => s.modal?.kind === "mission-list" ? s.activeTabId : null);
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const controller = useController();
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement>(null);
  const pointedRef = useRef<Element | null>(null);
  // 대화상자가 열리면 초점을 안으로 옮긴다 — 터미널 입력 칸에 초점이 남은 채 열리면(붙여넣기
  // 안내 등) Esc·Enter가 뒤의 셸로 간다. 이미 안에 초점이 있으면(autoFocus) 건드리지 않는다.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    pointedRef.current = null;
    let lastInside: HTMLElement | null = null;
    // Option+Tab 자체는 가로채지 않고 브라우저가 모달 밖으로 이동한 경우에만 순환한다.
    let nativeTab: "forward" | "backward" | null = null;
    const trackTab = (event: globalThis.KeyboardEvent) => {
      nativeTab = event.type === "keydown" && !event.defaultPrevented && event.key === "Tab" && event.altKey && !event.ctrlKey && !event.metaKey
        ? event.shiftKey ? "backward" : "forward"
        : null;
    };
    const containFocus = () => {
      if (useWorkbenchStore.getState().modal !== modal) return;
      const active = document.activeElement;
      const direction = nativeTab;
      nativeTab = null;
      if (active instanceof HTMLElement && dialog.contains(active)) {
        lastInside = active;
        return;
      }
      const controls = modalControls(dialog);
      if (direction && controls.length) {
        controls[direction === "backward" ? controls.length - 1 : 0].focus();
        return;
      }
      const target = lastInside && controls.includes(lastInside) ? lastInside : controls[0] ?? dialog;
      target.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", trackTab);
    document.addEventListener("keyup", trackTab);
    document.addEventListener("focusin", containFocus);
    containFocus();
    return () => {
      document.removeEventListener("keydown", trackTab);
      document.removeEventListener("keyup", trackTab);
      document.removeEventListener("focusin", containFocus);
    };
  }, [modal]);
  // 종료 확인은 Rust 쪽 대기 상태와 짝이라, 바깥 클릭으로 닫아도 취소를 알린다.
  const dismiss =
    modal?.kind === "quit"
      ? () => { if (!controller.quitPending) controller.cancelQuit(); }
      : modal?.kind === "palette" ? () => {
        if (!dialogRef.current?.querySelector("[data-unsaved-command]") || window.confirm(t("library.discardChanges"))) closeModal();
      } : closeModal;
  // WebKit은 단추·체크박스를 눌러도 초점을 주지 않아 body에 남는다(빈 곳을 누르면 어느 엔진이든) — 그때의 키는
  // 대화상자의 onKeyDown을 거치지 않아 Tab은 뒤의 화면(상태 막대 단추)이나 body로 빠지고 Esc는 닫지 못했다.
  // 대화상자 밖에서 눌린 Tab·Esc도 여기서 같은 규칙으로 다룬다.
  const compositionKeys = useCompositionKeys();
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
    <div className={`modal-backdrop${modal.kind === "quit" || modal.kind === "about" ? " quit-backdrop" : ""}`} role="presentation" onMouseDown={event => {
      event.preventDefault();
      // 안의 내용이 빠져 창이 짧아지면 방금 누른 자리에 배경이 드러난다. 그 자리를 이어 누른 것은 닫으려는 것이 아니다.
      if (!isRepeatedPress(event)) dismiss();
    }}>
      <div
        ref={dialogRef}
        data-kind={modal.kind}
        {...compositionKeys}
        className={`modal${modal.kind === "quit" ? " quit-modal" : modal.kind === "about" ? " about-modal" : ""}`}
        role="dialog"
        tabIndex={-1}
        aria-label={modal.kind === "palette" ? t("palette.aria") : modal.kind === "notice" ? t("notice.title") : undefined}
        aria-labelledby={modalTitles[modal.kind]}
        aria-describedby={modalDescriptions[modal.kind]}
        aria-modal="true"
        onMouseDown={(e) => {
          e.stopPropagation();
          pointedRef.current = (e.target as Element).closest(MODAL_TAB_STOPS);
        }}
        onKeyDown={(event) => {
          // WebKit은 체크박스를 클릭하면 모달 컨테이너에 초점을 둘 수 있다.
          const cycleAll = modal.kind === "shortcut-help" || modal.kind === "memory-diagnostics" || modal.kind === "search" ||
            modal.kind === "close-panes" || modal.kind === "quit" || modal.kind === "projects" || modal.kind === "handoff" ||
            modal.kind === "shell-select" || modal.kind === "move-pane" || modal.kind === "merge-tab" ||
            modal.kind === "regroup" || modal.kind === "resume-agents" || modal.kind === "palette" || modal.kind === "mission-list" ||
            modal.kind === "terminal-overview" || modal.kind === "notice";
          keepTabInModal(event, event.currentTarget, pointedRef.current, cycleAll);
          // 내부에서 발생한 Esc만 QuitDialog가 직접 처리한다.
          if (modal.kind === "quit" && event.target !== event.currentTarget) return;
          if (!escapeCloses(event.key, event.defaultPrevented, event.nativeEvent)) return;
          event.preventDefault();
          dismiss();
        }}
      >
        {modal.kind === "close-panes" ? <ClosePanesDialog {...modal} /> : null}
        {modal.kind === "about" ? <AboutDialog key={modal.version} version={modal.version} onClose={closeModal} /> : null}
        {modal.kind === "memory-diagnostics" ? <MemoryDiagnosticsDialog report={modal.report} onClose={closeModal} /> : null}
        {modal.kind === "quit" ? modal.draftLoss ? <QuitDraftWarning /> : <QuitDialog sessions={modal.sessions} /> : null}
        {modal.kind === "projects" ? <ProjectDialog /> : null}
        {modal.kind === "palette" ? <Palette platform={props.platform} /> : null}
        {modal.kind === "shortcut-help" && <>
          <header className="shortcut-help-header">
            <h2 id="shortcut-help-title">{t("menu.native.shortcuts")}</h2>
            <button type="button" autoFocus aria-keyshortcuts="Escape" onClick={closeModal}>{t("shortcutHelp.close")}</button>
          </header>
          <p id="shortcut-help-hint">{t("shortcutHelp.hint")}</p>
          <div className="shortcut-help-list" role="region" tabIndex={0} aria-labelledby="shortcut-help-title">
            <ShortcutTable platform={props.platform} />
          </div>
        </>}
        {modal.kind === "search" ? <SearchDialog /> : null}
        {modal.kind === "handoff" ? <HandoffDialog key={JSON.stringify([modal.source.sessionId, modal.automationRuleId])} source={modal.source} automationRuleId={modal.automationRuleId} /> : null}
        {modal.kind === "managed-run" ? <ManagedRunDialogFeature /> : null}
        {modal.kind === "shell-select" ? <ShellSelectModal platform={props.platform} /> : null}
        {modal.kind === "agent-sessions" ? <AgentSessionsDialog /> : null}
        {modal.kind === "terminal-overview" ? <TerminalOverview restoring={props.restoring} onRetryRestore={props.onRetryRestore} /> : null}
        {modal.kind === "resume-agents" ? <ResumeAgentsDialog workloadIds={modal.workloadIds} /> : null}
        {/* 재배치(04-ui §2-5): pane 이동과 탭 합치기는 같은 "대상 탭 고르기" 화면이다. */}
        {modal.kind === "move-pane" || modal.kind === "merge-tab" ? <MoveTargetDialog modal={modal} /> : null}
        {modal.kind === "regroup" ? <RegroupDialog plan={modal.plan} /> : null}
        {modal.kind === "mission-list" ? <MissionList inDialog key={listTabId} onClose={closeModal} /> : null}
        {modal.kind === "notice" ? (
          <NoticeDialog message={modal.message} detail={modal.detail} />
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
      onCancel={closeModal}
      onPick={(profile, saveDefault) => {
        closeModal();
        if (saveDefault && !useShellProfileStore.getState().setDefault(profile.id)) {
          useWorkbenchStore.getState().setToast(t("terminal.select.saveFailed"));
        }
        controller.newTerminal({
          program: profile.program,
          argv: profile.argv,
          label: profileDisplayLabel(profile, t),
        });
      }}
    />
  );
}

function Palette({ platform }: { platform: Platform }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  // 사용자가 바꾼 단축키를 반영한다 — 팔레트가 옛 조합을 보여 주면 재정의가 아니다.
  const overrides = usePreferences((s) => s.shortcutOverrides);
  const inLayout = useWorkbenchStore((s) => s.page === "layout");
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const toggleQueueDrawer = useWorkbenchStore((s) => s.toggleQueueDrawer);
  const setGraphDrawer = useWorkbenchStore((s) => s.setGraphDrawer);
  const openModal = useWorkbenchStore((s) => s.openModal);
  const startTabRename = useWorkbenchStore((s) => s.startTabRename);
  const activeTabId = useWorkbenchStore((s) => s.activeTabId);
  const focusedLeafId = useWorkbenchStore((s) => s.focusedLeafId);
  const runningAutomation = useAutomationStore(
    (state) => state.rules.filter((rule) => rule.status === "active").length,
  );
  const missionProtocol = useWorkbenchStore((s) => s.missionProtocol);
  const heldInput = useBroadcastHolds((s) => s.held);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const queryRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusedOption = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const option = focusedOption.current;
    if (!option || (option.isConnected && !option.disabled)) return;
    focusedOption.current = null;
    if (document.activeElement === document.body || document.activeElement === option) queryRef.current?.focus();
  });

  // 데몬이 mission_protocol을 선언하지 않으면 AI 작업 명령은 비활성 + 사유(개발 빌드),
  // 프로덕션 빌드에서는 숨긴다. 데몬이 앱보다 새로우면 앱 업데이트를 안내한다.
  const missionEntry = missionEntryState(missionProtocol);
  const missionReason = missionEntry.reasonKey ? t(missionEntry.reasonKey) : undefined;

  const commands = useMemo<PaletteCommand[]>(
    () => [
      { label: t("palette.splitRow"), run: () => controller.dispatchShortcut("split-row"), shortcut: "split-row",
        keywords: ["split", "pane", "terminal", "분할", "터미널", "좌우", "side", "left", "right", "vertical"] },
      { label: t("palette.splitColumn"), run: () => controller.dispatchShortcut("split-column"), shortcut: "split-column",
        keywords: ["split", "pane", "terminal", "분할", "터미널", "상하", "stacked", "top", "bottom", "horizontal"] },
      { label: t("palette.closePane"), run: () => controller.dispatchShortcut("close-pane"), shortcut: "close-pane" },
      { label: t("palette.paste"), run: runOnTerminalPage(() => controller.dispatchShortcut("paste")), shortcut: "paste" },
      { label: t("palette.search"), run: runOnTerminalPage(() => openModal({ kind: "search" })), shortcut: "search" },
      { label: t("project.title"), run: () => openModal({ kind: "projects" }),
        keywords: [t("project.create"), "workspace", "project", "create", "restore", "작업 공간", "생성", "복원", "워크스페이스"] },
      {
        label: t("settings.title"),
        keywords: ["settings", "설정"],
        keepOpen: true,
        run: () => {
          if (confirmPageNavigation()) useWorkbenchStore.getState().openSettings("general");
        },
      },
      { label: t("menu.native.shortcuts"), keywords: ["?", "help", "도움말", "keyboard shortcuts", "키보드 단축키"],
        run: () => openModal({ kind: "shortcut-help" }) },
      { label: t("palette.managedRun"), run: () => openModal({ kind: "managed-run" }) },
      { label: t("palette.agentSessions"), run: () => openModal({ kind: "agent-sessions" }) },
      { label: t("terminalOverview.title"), run: () => openModal({ kind: "terminal-overview" }) },
      { label: t("missions.office.title"), keywords: ["3D", "office", "오케스트레이션"], run: () => openWorkspaceOffice() },
      {
        label: t("palette.automation"),
        // 대상은 화면에서 고른다 — 패널 메뉴와 달리 여기는 초점 pane 기본값만 준다.
        run: () => useWorkbenchStore.getState().openAutomation(focusedLeafId),
        keywords: [
          "automation", "자동", "auto", "input", "입력", "loop", "반복", "repeat", "continue", "계속",
          "idle", "무출력", "schedule", "예약", "timer", "타이머", "cron", "command", "명령",
        ],
      },
      ...(runningAutomation > 0 ? [{
        label: t("palette.pauseAllAutomation"),
        run: () => { void controller.pauseAllAutomation(); },
        keywords: ["automation", "auto", "자동", "입력", "pause", "stop", "멈춤", "정지", "중단"],
      }] : []),
      { label: t("palette.nextAwaiting"), run: () => controller.dispatchShortcut("next-awaiting"), shortcut: "next-awaiting" },
      { label: t("palette.resumeAll"), run: () => controller.dispatchShortcut("resume-all"), shortcut: "resume-all" },
      ...(missionEntry.hidden
        ? []
        : [
            {
              label: t("palette.missionNew"),
              // Cmd+Shift+M(new-mission)과 같은 대화상자를 연다 — 조합을 숨기면 팔레트에서만 길을 잃는다.
              // as const: 조건부 배열 안에서는 리터럴이 string으로 넓어져 PaletteCommand에 맞지 않는다.
              shortcut: "new-mission" as const,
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
              label: t("missions.fleet.title"),
              run: openMissionFleet,
              disabled: !missionEntry.enabled,
              disabledReason: missionReason,
              keywords: [...MISSION_PALETTE_KEYWORDS, "통합 관제", "실행 현황", "mission overview", "fleet"],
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
      { label: t("palette.openQueue"), run: runOnTerminalPage(() => toggleQueueDrawer(true)), shortcut: "queue-toggle" },
      { label: t("palette.openGraph"), run: runOnTerminalPage(() => setGraphDrawer(true)) },
      { label: t("palette.newTab"), run: runOnTerminalPage(() => controller.newTab()), shortcut: "new-tab" },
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
      {
        label: t(inLayout ? "layoutEditor.return" : "palette.layoutEditor"),
        keywords: [t("layoutEditor.title")],
        run: () => {
          const store = useWorkbenchStore.getState();
          if (store.page === "settings" && store.profileDirty && !window.confirm(t("profile.leaveUnsaved"))) return;
          store.setPage(inLayout ? "terminal" : "layout");
        },
        shortcut: "layout-editor",
      },
      { label: t("palette.broadcast"), run: runOnTerminalPage(() => controller.toggleBroadcast()), shortcut: "broadcast-toggle" },
      // 동시 입력에서 입력이 거절돼 멈춘 창(broadcastDrop.ts)마다 하나 — 창 머리의 단추는 터미널에서 키보드로 닿기 어렵다.
      // 고른 창만 풀고 그 창으로 간다: 어긋난 입력 줄을 보고 이어 치게.
      ...heldPanes(heldInput).map(({ viewId, sessionId, name }) => ({
        resultId: "held-input:" + viewId,
        label: t("palette.resumeHeldInput", { title: safeCommand(name) }),
        keywords: ["broadcast", "hold", "held", "resume", "동시", "멈춤", "재개", "확인"],
        run: runOnTerminalPage(() => confirmInputHold(viewId, () => controller.focusSessionPane(sessionId))),
      })),
      { label: t("palette.memoryDiagnostics"), run: () => controller.copyMemoryDiagnostics() },
      { label: t("palette.quit"), run: () => controller.requestQuit() },
    ],
    // t는 언어가 바뀌면 새로 바인딩돼 라벨도 다시 계산된다.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- missionEntry는 protocol에서 파생된다.
    [controller, openModal, toggleQueueDrawer, setGraphDrawer, startTabRename, activeTabId, focusedLeafId, inLayout, t, missionProtocol, runningAutomation, heldInput],
  );

  const tabs = useWorkbenchStore(s => s.tabs);
  const pane = useWorkbenchStore(s => s.focusedLeafId ? s.panes[s.focusedLeafId] : undefined);
  const client = controller.paletteClient?.(pane?.hostId);
  const session = pane?.phase === "live" && !pane.readOnly ? pane.sessionId ?? undefined : undefined;
  const target = safeCommand([pane?.hostId ?? "local", pane?.title, session?.slice(-8)].filter(Boolean).join(" · "));
  const [view, navigate] = useState<LibraryView>({ scope: "all" });
  const global = view.scope === "all" && !view.edit;
  const search = usePaletteSearch(global ? client : undefined, "all", query);
  const searchTabs = global && query.trim() ? tabs : null;
  useLayoutEffect(() => {
    // 조회 결과가 늘거나 선택한 탭이 닫혀도 Enter로 실행할 항목을 보여 준다.
    if ((search.page || searchTabs) && document.activeElement === queryRef.current) {
      listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }, [search.page, searchTabs]);
  const editor = { client, session, target, view, navigate };
  if (view.edit) return <CommandEditor key={JSON.stringify([pane?.hostId, pane?.sessionId])} {...editor} />;
  if (!global) return <CommandLibrary key={view.scope + ":" + pane?.hostId} {...editor} />;
  const sensitive = query === "[redacted]";
  const filtered = sensitive ? [] : commands.filter((c) => paletteCommandMatches(c, query));
  if (!sensitive && query.trim()) {
    const nameCounts = new Map<string, number>();
    const matches = tabs.flatMap((tab, index) => {
      if (tab.kind !== "terminal") return [];
      const name = safeCommand(tab.title);
      if (!paletteCommandMatches({ label: name }, query)) return [];
      // 자모 조합 방식만 다른 동명 탭에도 번호를 붙이되 표시할 제목은 그대로 둔다.
      const nameKey = name.normalize("NFC");
      nameCounts.set(nameKey, (nameCounts.get(nameKey) ?? 0) + 1);
      return [{ tab, name, nameKey, index }];
    });
    for (const { tab, name, nameKey, index } of matches) {
      const label = (nameCounts.get(nameKey) ?? 0) > 1 ? `${name} · ${t("app.tabTitle", { index: index + 1 })}` : name;
      filtered.push({ resultId: "tab:" + tab.id, label: t("library.tab", { name: label }),
        run: runOnTerminalPage(() => useWorkbenchStore.getState().setActiveTab(tab.id)) });
    }
    for (const entry of search.page?.entries ?? []) {
      if (!entry.pattern) continue;
      const scope = entry.outcome ? "recent" : "templates";
      filtered.push({ resultId: scope + ":" + entry.id, label: t("library." + scope) + " · " + entry.name + " · " + entry.pattern,
        keepOpen: true, run: () => navigate({ scope, edit: entry }) });
    }
  }
  const enabled = navigableMenuIndexes(filtered);
  const position = selected === null ? 0 : Math.max(0, enabled.findIndex(index => paletteResultKey(filtered[index]) === selected));
  const activeIndex = enabled[position] ?? -1;
  const updateReason = missionEntry.availability === "update-app" && activeIndex < 0
    ? filtered[0]?.disabledReason : undefined;
  // 호스트를 찾지 못해 조회를 시작하지 못한 검색도 다시 시도할 수 있어야 한다.
  const queryError = sensitive ? t("library.palette_sensitive") : search.invalidQuery ? t("library.searchLimit") : undefined;
  const searchFailed = !queryError && search.failed && (!!client || !!query.trim());
  const searchStatus = !queryError && !searchFailed && !filtered.length
    ? (client && !search.page ? "library.loading" : "library.none") : undefined;
  const changeQuery = (value: string) => {
    setQuery(safeCommand(value));
    setSelected(null);
    if (listRef.current) listRef.current.scrollTop = 0;
  };
  const clearSearch = <button type="button" onClick={() => {
    changeQuery("");
    queryRef.current?.focus();
  }}>{t("library.clearSearch")}</button>;
  const selectAndReveal = (index: number) => {
    setSelected(paletteResultKey(filtered[index]));
    const list = listRef.current;
    const row = list?.children[index];
    // Tab으로 결과에 진입한 뒤에는 Enter가 실행할 버튼으로 초점도 옮긴다.
    if (list?.contains(document.activeElement)) row?.querySelector("button")?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };
  const moveSelection = (step: 1 | -1, page = false) => {
    let next = enabled[position + step] ?? activeIndex;
    if (next < 0) return;
    const list = page ? listRef.current : null;
    const height = list?.clientHeight ?? 0;
    if (list && height > 0) {
      // 긴 명령은 여러 줄로 접힌다. 실제 행 위치로 한 화면을 재고 최소 한 항목은 이동한다.
      const startTop = (list.children[activeIndex] as HTMLElement).offsetTop;
      for (let i = position + 2 * step; i >= 0 && i < enabled.length; i += step) {
        const row = list.children[enabled[i]] as HTMLElement;
        if (Math.abs(row.offsetTop - startTop) > height) break;
        next = enabled[i];
      }
    }
    selectAndReveal(next);
  };
  const runCommand = (index: number): void => {
    const command = filtered[index];
    if (!command || command.disabled) return;
    if (!command.keepOpen) closeModal();
    command.run();
  };
  const handlePaletteKey = (event: KeyboardEvent<HTMLDivElement>) => {
    // 한글 후보 창의 키는 입력기가 처리한다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (escapeCloses(event.key, event.defaultPrevented, event.nativeEvent)) {
      event.preventDefault();
      event.stopPropagation();
      closeModal();
      return;
    }
    const onResult = event.target instanceof HTMLButtonElement && listRef.current?.contains(event.target);
    if (!(event.target instanceof HTMLInputElement) && !onResult) return;
    // 결과 버튼의 Enter·Space 실행은 브라우저에 맡긴다.
    if (onResult && (event.key === "Enter" || event.altKey || event.ctrlKey || event.metaKey)) return;
    // 보조 키를 조합한 방향키는 검색어 편집과 선택에 맡긴다.
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") &&
        (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
    switch (event.key) {
      case "ArrowDown":
        moveSelection(1);
        break;
      case "ArrowUp":
        moveSelection(-1);
        break;
      case "PageDown":
      case "PageUp":
      case "Home":
      case "End":
        if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || activeIndex < 0) return;
        if (event.key === "Home") selectAndReveal(enabled[0]);
        else if (event.key === "End") selectAndReveal(enabled[enabled.length - 1]);
        else moveSelection(event.key === "PageDown" ? 1 : -1, true);
        break;
      case "Enter":
        if (!event.repeat) runCommand(activeIndex);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="command-palette" onKeyDown={handlePaletteKey}>
      <LibraryNav scope="all" navigate={navigate} />
      <label className="palette-query-label" htmlFor="palette-query">{t("palette.aria")}</label>
      <input
        id="palette-query"
        ref={queryRef}
        className="palette-input"
        autoFocus
        placeholder={t("palette.placeholder")}
        value={query}
        aria-invalid={!!queryError || undefined}
        aria-errormessage={queryError ? "palette-query-error" : undefined}
        aria-describedby={queryError ? "palette-query-error" : [
          updateReason && "palette-update-reason",
          searchFailed && "palette-search-error",
          searchStatus && "palette-search-status",
        ].filter(Boolean).join(" ") || undefined}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded="true"
        aria-controls="palette-listbox"
        aria-activedescendant={activeIndex >= 0 ? `palette-option-${activeIndex}` : undefined}
        onChange={e => changeQuery(e.target.value)}
      />
      {!query.trim() && !!search.page?.entries.length && <div className="library-pins">
        {search.page.entries.map(entry => <button type="button" key={entry.id} disabled={!entry.pattern}
          onClick={() => navigate({ scope: "templates", edit: entry })}>
          {t("library.pinned")} · {entry.name}
        </button>)}
      </div>}
      {queryError ? <p role="alert" id="palette-query-error">{queryError}{search.invalidQuery && <> {clearSearch}</>}</p> :
        searchFailed ? <p role="alert">
          <span id="palette-search-error">
            {search.failedScope ? t("library.partialError", { scope: t("library." + search.failedScope) }) : t("library.error")}
          </span>{" "}
          <button type="button" onClick={() => {
            queryRef.current?.focus();
            search.reload();
          }}>{t("library.retry")}</button>
        </p>
          : searchStatus && <p>
            <span role="status" id="palette-search-status">{t(searchStatus)}</span>
            {searchStatus === "library.none" && query.trim() && <> {clearSearch}</>}
          </p>}
      {updateReason && <p role="status" id="palette-update-reason">{updateReason}</p>}
      <ul ref={listRef} className="palette-list" id="palette-listbox" role="listbox" aria-label={t("palette.aria")}>
        {filtered.map((cmd, index) => {
          const shortcut = paletteShortcut(cmd, platform, overrides);
          return (
            <li
              key={paletteResultKey(cmd)}
              role="option"
              aria-selected={index === activeIndex}
              aria-disabled={cmd.disabled || undefined}
              id={`palette-option-${index}`}
            >
              <button
                type="button"
                className={[index === activeIndex ? "palette-selected" : "", shortcut ? "palette-with-shortcut" : ""]
                  .filter(Boolean).join(" ") || undefined}
                disabled={cmd.disabled}
                title={cmd.disabledReason}
                // 조합은 kbd에만 보이고, 보조기술에는 이 속성으로 알린다 — 접근 이름이 두 번 읽히지 않게.
                aria-keyshortcuts={shortcut?.aria}
                onFocus={event => {
                  focusedOption.current = event.currentTarget;
                  setSelected(paletteResultKey(cmd));
                }}
                onMouseMove={() => {
                  // 결과 버튼에 초점이 있으면 Enter는 그 버튼을 실행한다.
                  if (listRef.current?.contains(document.activeElement)) return;
                  if (!cmd.disabled && pointerMoved()) setSelected(paletteResultKey(cmd));
                }}
                onClick={() => runCommand(index)}
              >
                {cmd.label}
                {shortcut ? <kbd className="palette-shortcut" aria-hidden="true">{shortcut.hint}</kbd> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// term_contracts::session::search_limits::QUERY_MAX — 데몬은 trim 후 UTF-8 바이트를 센다.
const JOURNAL_QUERY_MAX_BYTES = 256;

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
  const [query, setQuery] = useState(() => {
    // 선택한 출력이 정규식으로 해석되거나 여러 줄이 한 줄로 합쳐지지 않게 한다.
    if (lastSearchFlags.regex) return "";
    const text = controller.focusedSelectionText?.() ?? "";
    return text.length <= 512 && !/[\r\n]/.test(text) && text.trim() ? text : "";
  });
  const queryRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    // 열 때만 전체 선택한다. Enter를 누르기 전에는 터미널의 선택과 스크롤을 유지한다.
    if (queryRef.current?.value) queryRef.current.select();
  }, []);
  const [scope, setScope] = useState<"scrollback" | "journal">("scrollback");
  const [flags, setFlags] = useState<SearchFlags>(lastSearchFlags);
  const [feedback, setFeedback] = useState<SearchFeedback | null>(null);
  // 지금 일치가 대화상자 밑에 깔리면 화면 반대쪽(위↔아래)으로 비켜 선다 — 그대로면 "1개 중 1번째"만 보이고 일치는 가려졌다.
  const [below, setBelow] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  // 입력으로 찾은 마지막 검색어 — 조합이 끝난 같은 글자가 두 번 들어와도 다음 일치로 넘어가지 않게.
  const typed = useRef("");
  const composingQuery = useRef(false);
  const journalRequest = useRef<object | null>(null);
  const journalResults = feedback?.kind === "results" ? feedback.result : null;
  const invalidRegex = feedback?.kind === "message" && feedback.key === "search.invalidRegex";
  const noMatches = feedback?.kind === "message" && feedback.key === "search.none";
  const journalTerm = scope === "journal" ? query.trim() : "";
  const journalBytes = journalTerm ? new TextEncoder().encode(journalTerm).length : 0;
  const tooLong = journalBytes > JOURNAL_QUERY_MAX_BYTES;
  const canSearchJournal = journalBytes > 0 && !tooLong;
  const status = tooLong ? t("search.journal.tooLong", { bytes: journalBytes, limit: JOURNAL_QUERY_MAX_BYTES })
    : feedback?.kind === "pending" ? t("search.journal.searching")
    : feedback?.kind === "message" ? t(feedback.key)
      : feedback?.kind === "position" ? t("search.position", { index: feedback.index, count: feedback.count })
        : journalResults ? t(journalSearchStatus(journalResults), { count: journalResults.matches.length }) : null;
  const journalStatus = scope === "journal" && status ? "terminal-search-status" : undefined;
  // 닫으면 스크롤백에 남긴 일치 항목 강조를 지운다.
  useEffect(() => () => controller.clearSearchHighlights(), [controller]);
  const changeScope = (next: typeof scope) => {
    journalRequest.current = null;
    setScope(next);
    setFeedback(null);
    // 저널에서 검색어를 지운 뒤 다시 열 때 이전 터미널 일치가 검색어로 되살아나지 않게 한다.
    controller.clearSearchHighlights(next === "journal");
    typed.current = "";
    if (next === "scrollback") searchAsTyped(query, flags);
  };
  const changeFlag = (flag: keyof SearchFlags, on: boolean) => {
    const next = { ...flags, [flag]: on };
    lastSearchFlags = next;
    setFlags(next);
    setFeedback(null);
    // 같은 검색어라도 옵션이 바뀌면 지난 강조는 다른 결과다.
    controller.clearSearchHighlights();
    // 친 검색어가 있으면 그 옵션으로 바로 다시 찾는다 — 아직 그려지지 않은 새 옵션을 직접 넘긴다.
    typed.current = "";
    if (scope === "scrollback") searchAsTyped(query, next);
  };
  /** 검색어로 찾아 결과를 알린다. 일치가 대화상자에 가려지면 그 일치의 화면 위치, 아니면 null. */
  const execute = (term: string, direction: "next" | "previous", searchFlags: SearchFlags) => {
    const { found, index, count, invalidPattern } = controller.searchFocused(term, direction, searchFlags);
    setFeedback(invalidPattern ? { kind: "message", key: "search.invalidRegex" }
      : found && index !== null && count !== null ? { kind: "position", index, count }
        : { kind: "message", key: found ? "search.found" : "search.none" });
    const match = found ? controller.searchMatchRect() : null;
    const box = dialogRef.current?.closest(".modal")?.getBoundingClientRect();
    return match && box && match.left < box.right && box.left < match.right && match.top < box.bottom && box.top < match.bottom
      ? match
      : null;
  };
  const run = (direction: "next" | "previous") => {
    if (!query) return;
    // 가려진 채 다시 찾으면 반대쪽으로 — 누른 사람이 고른 자리다.
    if (execute(query, direction, flags)) setBelow((current) => !current);
  };
  /** 입력하는 동안 바로 찾는다(브라우저·편집기의 찾기처럼) — Enter는 다음 일치로 간다. */
  const searchAsTyped = (term: string, searchFlags: SearchFlags) => {
    if (!term) {
      typed.current = "";
      return;
    }
    if (term === typed.current) return;
    typed.current = term;
    const covered = execute(term, "next", searchFlags);
    // 가려진 일치가 화면 위쪽이면 아래로, 아래쪽이면 위로 — 글자를 더 칠 때마다 오락가락하지 않게 일치 위치로만 정한다.
    if (covered) setBelow(covered.top < window.innerHeight / 2);
  };
  const runJournal = async () => {
    if (!canSearchJournal || journalRequest.current || feedback?.kind === "pending") return;
    const request = { kind: "pending" } as const;
    journalRequest.current = request;
    setFeedback(request);
    let next: SearchFeedback;
    try {
      next = { kind: "results", result: await controller.searchJournals(journalTerm) };
    } catch {
      next = { kind: "message", key: "search.journal.failed" };
    }
    // 같은 검색어로 돌아왔더라도 지금 화면이 기다리는 요청에만 응답한다.
    setFeedback((current) => current === request ? next : current);
    if (journalRequest.current === request) journalRequest.current = null;
  };
  const navigateResults = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented ||
        (event.key !== "ArrowDown" && event.key !== "ArrowUp") ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        composingQuery.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;

    const down = event.key === "ArrowDown";
    if (scope === "scrollback") {
      if (event.target !== queryRef.current || !query) return;
      event.preventDefault();
      run(down ? "next" : "previous");
      return;
    }
    if (!journalResults?.matches.length) return;
    let row: Element | null;
    if (event.target === queryRef.current ||
        (event.target instanceof HTMLButtonElement && event.target.matches(".modal-actions button"))) {
      const list = event.currentTarget.querySelector(".search-journal-results ul");
      row = (down ? list?.firstElementChild : list?.lastElementChild) ?? null;
    } else {
      if (!(event.target instanceof HTMLButtonElement)) return;
      const current = event.target.closest(".search-journal-results li");
      if (!current) return;
      row = down ? current.nextElementSibling : current.previousElementSibling;
    }
    // 열린 세션은 이동 단추, 종료된 세션은 복사 단추가 첫 동작이다.
    event.preventDefault();
    (row?.querySelector("button") ?? queryRef.current)?.focus();
  };
  return (
    <div ref={dialogRef} className={`search-dialog${below ? " below" : ""}`} onKeyDown={navigateResults}>
      <h2 id="search-title"><label htmlFor="terminal-search-query">{t("search.title")}</label></h2>
      <p id="terminal-search-hint" className="muted">{t(scope === "journal" ? "search.journal.hint" : "search.hint")}</p>
      <input
        id="terminal-search-query"
        ref={queryRef}
        autoFocus
        className="palette-input"
        value={query}
        placeholder={t("search.placeholder")}
        aria-label={t("search.aria")}
        aria-describedby={invalidRegex || noMatches || journalStatus ? "terminal-search-hint terminal-search-status" : "terminal-search-hint"}
        aria-invalid={invalidRegex || tooLong || undefined}
        aria-errormessage={invalidRegex || tooLong ? "terminal-search-status" : undefined}
        onChange={(e) => {
          setQuery(e.target.value);
          // 기록 검색은 앞뒤 공백을 제외한 검색어가 같으면 진행 중인 요청과 결과를 유지한다.
          if (scope === "journal" && e.target.value.trim() === journalTerm) return;
          // 조합 종료에서 이미 찾은 확정 글자의 후속 input은 안내와 강조를 유지한다.
          if (scope === "scrollback" && e.target.value && e.target.value === typed.current) return;
          journalRequest.current = null;
          setFeedback(null);
          // 바뀐 검색어에 지난 검색어의 강조가 남지 않게 한다.
          controller.clearSearchHighlights(scope === "scrollback" && !e.target.value);
          // 조합 중(한글 등)에는 찾지 않는다 — 조합이 끝난 글자로 한 번만.
          const composing = composingQuery.current || (e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing);
          // 조합을 취소해 원래 검색어로 돌아와도 방금 지운 강조를 다시 그린다.
          if (composing) typed.current = "";
          else if (scope === "scrollback") searchAsTyped(e.target.value, flags);
        }}
        onCompositionStart={() => { composingQuery.current = true; }}
        onBlur={() => { composingQuery.current = false; }}
        onCompositionEnd={(e) => {
          composingQuery.current = false;
          // WebKit은 조합이 끝난 마지막 input도 조합 중으로 알린다.
          if (scope === "scrollback") searchAsTyped(e.currentTarget.value, flags);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
            if (scope === "journal") {
              if (!e.repeat) void runJournal();
            } else run(e.shiftKey ? "previous" : "next");
          }
        }}
      />
      <div className="search-scope" role="radiogroup" aria-label={t("search.scope.aria")}>
        <label>
          <input
            type="radio"
            name="search-scope"
            checked={scope === "scrollback"}
            tabIndex={scope === "scrollback" ? 0 : -1}
            onChange={() => changeScope("scrollback")}
          />
          {t("search.scope.scrollback")}
        </label>
        <label>
          <input
            type="radio"
            name="search-scope"
            checked={scope === "journal"}
            tabIndex={scope === "journal" ? 0 : -1}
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
      <div className="modal-actions" onMouseDown={event => {
        // 결과 이동을 클릭한 직후에도 검색어 편집과 ↑↓ 탐색을 이어 간다. Tab으로 옮긴 초점은 유지한다.
        if (scope === "scrollback" && event.button === 0 && document.activeElement === queryRef.current &&
            event.target instanceof HTMLButtonElement) event.preventDefault();
      }}>
        {scope === "scrollback" ? (
          <>
            <button type="button" disabled={!query} onClick={() => run("previous")}>
              {t("search.prev")}
            </button>
            <button type="button" disabled={!query} onClick={() => run("next")}>
              {t("search.next")}
            </button>
          </>
        ) : (
          <button type="button" onClick={() => void runJournal()} disabled={!canSearchJournal}
            onKeyDown={(e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); }}
            aria-describedby={journalStatus} aria-busy={feedback?.kind === "pending"}
            aria-disabled={!canSearchJournal || feedback?.kind === "pending"}>
            {t("search.journal.run")}
          </button>
        )}
      </div>
      {status ? <p id="terminal-search-status" className="muted" role="status">{status}</p> : null}
      {scope === "journal" && journalResults ? <JournalSearchResults result={journalResults} term={journalTerm} /> : null}
    </div>
  );
}

function journalSearchStatus(result: SessionSearchResult) {
  const empty = result.matches.length === 0;
  if (result.truncated) return empty ? "search.journal.truncatedEmpty" : "search.journal.truncated";
  return empty ? "search.none" : "search.journal.resultCount";
}

function JournalSearchResults({ result, term }: { result: SessionSearchResult; term: string }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const id = useId();
  const copyRequest = useRef(0);
  const [jumpFailed, setJumpFailed] = useState(false);
  const [manual, setManual] = useState<{ lineId: string; button: HTMLButtonElement } | null>(null);
  const manualField = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (manual && document.activeElement === manual.button) manualField.current?.focus();
  }, [manual]);
  // 기록은 로컬 데몬에서만 조회하므로 같은 ID의 원격 창은 이동 대상이 아니다.
  const openSessions = useWorkbenchStore(useShallow((s) => new Set(Object.values(s.panes)
    .filter(pane => normalizeHostId(pane.hostId) === "local").map(pane => pane.sessionId))));
  const focusedResult = useRef<{ jump: HTMLButtonElement; row: HTMLLIElement } | null>(null);
  useLayoutEffect(() => {
    const last = focusedResult.current;
    if (!last || last.jump.isConnected) return;
    focusedResult.current = null;
    // 세션 종료로 이동 단추가 사라져 초점을 잃었을 때만 같은 행의 복사 단추로 이어간다.
    if (document.activeElement === document.body) last.row.querySelector("button")?.focus();
  }, [openSessions]);
  // 기록 검색은 대소문자를 구분하지 않는 문자열 검색이다. 캡처로 원문 표기를 보존한다.
  const literal = term.replace(/[.*+?^${}()[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(${literal})`, "iu");
  return (
    <div className="search-journal-results">
      {jumpFailed && <p role="alert">{t("search.journal.gotoFailed")}</p>}
      {result.matches.length > 0 && (
        <ul>
          {result.matches.map((match, index) => {
            const lineId = `${id}-line-${index}`;
            const excerpt = (
              <>
                <span className="search-journal-session" title={match.session_id}>{match.session_id.slice(0, 8)}</span>
                <span className="search-journal-line" id={lineId}>
                  {match.line.split(pattern).map((part, position) =>
                    position % 2 === 1 ? <mark key={position}>{part}</mark> : part)}
                </span>
              </>
            );
            return (
              <li key={`${match.session_id}:${match.seq}`}>
                {openSessions.has(match.session_id) ? (
                  <button type="button" className="search-journal-excerpt" title={t("search.journal.goto")}
                    onFocus={({ currentTarget: jump }) => {
                      const row = jump.closest("li");
                      if (row) focusedResult.current = { jump, row };
                    }}
                    tabIndex={0} onClick={() => {
                      if (controller.focusSessionPane(match.session_id, "local")) closeModal();
                      else setJumpFailed(true);
                    }}>
                    {excerpt}
                  </button>
                ) : <div className="search-journal-excerpt">{excerpt}</div>}
                <button type="button" tabIndex={0} aria-describedby={lineId} onClick={async event => {
                  const button = event.currentTarget;
                  const request = ++copyRequest.current;
                  const copied = await controller.copyText(match.line);
                  if (request !== copyRequest.current) return;
                  // 다른 행의 복사 실패로도 기존 수동 복사 칸이 사라질 수 있다.
                  if (manual && (copied || manual.lineId !== lineId) && document.activeElement === manualField.current) {
                    manual.button.focus();
                  }
                  setManual(copied ? null : { lineId, button });
                }}>
                  {t("search.journal.copyExcerpt")}
                </button>
                {manual?.lineId === lineId && (
                  <label className="search-journal-manual">
                    <span role="alert">{t("search.journal.manualCopy")}</span>
                    <textarea ref={manualField} readOnly value={match.line} onFocus={event => event.currentTarget.select()} />
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function MemoryDiagnosticsDialog({ report, onClose }: { report: string; onClose: () => void }): JSX.Element {
  const { t } = useI18n();
  return (
    <div className="notice-dialog">
      <h2 id="memory-diagnostics-title"><label htmlFor="memory-diagnostics-report">{t("diagnostics.memory.title")}</label></h2>
      <p id="memory-diagnostics-copy-hint">{t("diagnostics.memory.manualCopy")}</p>
      <textarea
        id="memory-diagnostics-report"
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
        <button type="button" aria-keyshortcuts="Escape" onClick={onClose}>{t("notice.confirm")}</button>
      </div>
    </div>
  );
}

function NoticeDialog(props: { message: string; detail?: string }): JSX.Element {
  const { t } = useI18n();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  return (
    <div className="notice-dialog" role="alert">
      <p id="notice-message">{props.message || pasteTooLargeText(PASTE_MAX_BYTES)}</p>
      {props.detail && (
        <textarea className="palette-input" readOnly autoFocus aria-labelledby="notice-message"
          value={props.detail} onFocus={event => event.currentTarget.select()} />
      )}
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
  const [phase, setPhase] = useState<"keep" | "terminate" | "failed" | null>(null);
  const busy = phase === "failed" ? null : phase;
  const cancelRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const cancel = cancelRef.current;
    if (!cancel) return;
    const dialog = cancel.closest<HTMLElement>('[role="dialog"]');
    // 요청 중에는 모든 버튼이 비활성화된다. 대화상자에 초점을 두고 실패하면 취소로 돌려준다.
    if (busy) {
      dialog?.focus({ preventScroll: true });
    } else if (document.activeElement === document.body || document.activeElement === dialog) {
      cancel.focus();
    }
  }, [busy]);
  const decide = (terminate: boolean) => {
    if (busy) return;
    setPhase(terminate ? "terminate" : "keep");
    void controller.confirmQuit(terminate, { remember }).finally(() => {
      // 성공하면 컨트롤러가 모달을 닫는다. 실패하면 모달 안에도 안내를 남긴다.
      if (useWorkbenchStore.getState().modal?.kind === "quit") setPhase("failed");
    });
  };
  return (
    <div
      className="quit-dialog"
      onClickCapture={ignoreSecondClick}
      onKeyDown={(e) => {
        ignoreHeldEnter(e);
        if (escapeCloses(e.key, e.defaultPrevented, e.nativeEvent)) {
          e.preventDefault();
          if (!busy) controller.cancelQuit();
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
      <p id="quit-description" className="quit-description" role="status" aria-atomic="true">
        {phase === "keep" ? t("quit.keeping") : phase === "terminate" ? t("quit.terminating")
          : phase === "failed" ? t("quit.exitFailed") : t("quit.description", { n: sessions })}
      </p>
      <div className="quit-choices" aria-busy={busy !== null}>
        <button className="quit-choice" type="button" disabled={busy !== null} onClick={() => decide(false)}>
          <span className="quit-choice-copy">
            <strong>{t(busy === "keep" ? "quit.keeping" : "quit.keep")}</strong>
            <span>{t("quit.keepHint")}</span>
          </span>
          <span className="quit-choice-arrow" aria-hidden="true">{busy === "keep" ? "…" : "→"}</span>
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
        <label className="quit-remember" htmlFor="quit-remember">
          <input type="checkbox" id="quit-remember" aria-describedby="quit-description" checked={remember} disabled={busy !== null} onChange={(e) => setRemember(e.target.checked)} />
          <span>{t("quit.remember")}</span>
        </label>
        <button ref={cancelRef} className="quit-cancel" type="button" aria-keyshortcuts="Escape" autoFocus disabled={busy !== null} onClick={() => controller.cancelQuit()}>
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
  const listRef = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const updateTabStop = () => {
      list.tabIndex = list.scrollHeight > list.clientHeight || list.scrollWidth > list.clientWidth ? 0 : -1;
    };
    updateTabStop();
    // 창 크기나 글자 배율이 바뀌면 렌더 없이도 목록에 스크롤이 생길 수 있다.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateTabStop);
    observer.observe(list);
    return () => observer.disconnect();
  }, []);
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
      <h2 id="resume-agents-title">{t("queue.resumeAll.title")}</h2>
      <p id="resume-agents-description">{t("queue.resumeAll.description", { n: workloadIds.length })}</p>
      <ul className="resume-agents-list" aria-labelledby="resume-agents-title" ref={listRef}>
        {names.map((entry) => (
          <li key={entry.id}>
            {entry.agent ? <AgentIcon agent={entry.agent} /> : null}
            {entry.title}
          </li>
        ))}
      </ul>
      <div className="overlay-actions">
        <button type="button" autoFocus onClick={() => useWorkbenchStore.getState().closeModal()}>
          {t("terminal.close.cancel")}
        </button>
        <button type="button" onClick={start}>
          {t("queue.resumeAll.confirm")}
        </button>
      </div>
    </div>
  );
}

function ClosePanesDialog({
  leafIds,
  tabId,
  targetKey,
  closeAllTabs = false,
}: Extract<ModalState, { kind: "close-panes" }>): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const tabTitle = useWorkbenchStore(state =>
    tabId && !closeAllTabs ? state.tabs.find(tab => tab.id === tabId)?.title : undefined);
  const [remember, setRemember] = useState(false);
  const close = (terminate: boolean) => {
    const state = useWorkbenchStore.getState();
    if (targetKey !== closeTargetKey(leafIds, state, tabId)) {
      state.openModal({ kind: "notice", message: t("terminal.close.targetChanged") });
      return;
    }
    if (!closeAllTabs && terminate && remember) usePreferences.getState().setTerminateOnClose(true);
    useWorkbenchStore.getState().closeModal();
    void controller.confirmClosePanes(leafIds, terminate, tabId, closeAllTabs);
  };
  return <div className="close-panes-dialog" onKeyDown={ignoreHeldEnter} onClickCapture={ignoreSecondClick}>
    <h2 id="close-panes-title">{t(closeAllTabs ? "terminal.closeAll.title" : "terminal.close.title")}</h2>
    <p id="close-panes-description">
      {tabTitle && <strong style={{ display: "block", overflowWrap: "anywhere" }}>
        {t("app.closeTab", { title: terminalDisplayTitle(tabTitle) })}
      </strong>}
      {t(closeAllTabs ? "terminal.closeAll.description" : "terminal.close.description", { n: leafIds.length })}
    </p>
    {!closeAllTabs ? <label htmlFor="close-panes-remember">
      <input id="close-panes-remember" type="checkbox" aria-describedby="close-panes-description"
        checked={remember} onChange={e => setRemember(e.target.checked)} /> {t("terminal.close.remember")}
    </label> : null}
    <div className="overlay-actions">
      <button type="button" aria-keyshortcuts="Escape" autoFocus onClick={() => useWorkbenchStore.getState().closeModal()}>{t("terminal.close.cancel")}</button>
      <button type="button" disabled={!closeAllTabs && remember} onClick={() => close(false)}>{t(closeAllTabs ? "terminal.closeAll.detach" : "terminal.close.detach")}</button>
      {/* 실행 중 프로세스를 끝내는 쪽은 안전한 선택과 다른 모양이어야 한다 — 앱의 다른 위험 항목과 같은 .danger 규칙. */}
      <button type="button" className="danger" onClick={() => close(true)}>{t(closeAllTabs ? "terminal.closeAll.terminate" : "terminal.close.terminate")}</button>
    </div>
  </div>;
}
