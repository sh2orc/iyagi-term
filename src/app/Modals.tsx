/**
 * Modals: 명령 팔레트(Ctrl/Cmd+K), 관리 실행, 시작 터미널 선택,
 * 알림. modal이 열려 있으면 앱 단축키가 차단된다
 * (shortcuts.ts modalOpen).
 */

import { CommandEditor, CommandLibrary, LibraryNav, safeCommand, usePaletteSearch, type LibraryView } from "./CommandLibrary";
import { runOnTerminalPage } from "./layoutPage";
import { MODAL_TAB_STOPS, keepTabInModal, modalControls } from "./dialogFocus";
import { useCompositionKeys } from "./useCompositionKeys";
import { ProjectDialog } from "./ProjectDialog";
import { AboutDialog } from "./AboutDialog";
import { navigableMenuIndexes } from "./ActionMenu";
import { usePreferences } from "../store/preferences";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { ShortcutTable } from "../features/settings/ShortcutTable";
import { closeTargetKey, useWorkbenchStore, type ModalState } from "../store/workbenchStore";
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
import { effectiveBinding, shortcutHint, type KeyBinding, type Platform, type ShortcutAction, type ShortcutOverrides } from "../features/terminal/shortcuts";
import { PLAIN_SEARCH, type SearchFlags } from "../features/terminal/terminalSearch";
import { focusedRepositoryHint, openMissionCreate } from "../features/missions/entry";
import { missionEntryState } from "../features/missions/capability";
import { openMissionList } from "../features/missions/entryPoints";
import { MissionList } from "../features/missions/MissionList";
import { useAutomationStore } from "../features/automation/automationStore";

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
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return code.replace(/^Numpad/, "");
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
  "memory-diagnostics": "memory-diagnostics-title", "mission-list": "mission-list-title",
  projects: "projects-title", handoff: "handoff-title", quit: "quit-title",
  about: "about-title", regroup: "regroup-title", search: "search-title",
};

const modalDescriptions: Partial<Record<ModalState["kind"], string>> = {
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

export function ModalHost(props: { platform: Platform }): JSX.Element | null {
  const modal = useWorkbenchStore((s) => s.modal);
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
    const containFocus = () => {
      if (useWorkbenchStore.getState().modal !== modal) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && dialog.contains(active)) {
        lastInside = active;
        return;
      }
      const controls = modalControls(dialog);
      const target = lastInside && controls.includes(lastInside) ? lastInside : controls[0] ?? dialog;
      target.focus({ preventScroll: true });
    };
    document.addEventListener("focusin", containFocus);
    containFocus();
    return () => document.removeEventListener("focusin", containFocus);
  }, [modal]);
  // 종료 확인은 Rust 쪽 대기 상태와 짝이라, 바깥 클릭으로 닫아도 취소를 알린다.
  const dismiss =
    modal?.kind === "quit"
      ? () => { if (!controller.quitPending) controller.cancelQuit(); }
      : closeModal;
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
      dismiss();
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
          const cycleAll = modal.kind === "shortcut-help" || modal.kind === "memory-diagnostics" ||
            modal.kind === "close-panes" || modal.kind === "quit" || modal.kind === "projects" || modal.kind === "handoff" ||
            modal.kind === "shell-select" || modal.kind === "move-pane" || modal.kind === "merge-tab" ||
            modal.kind === "resume-agents" || modal.kind === "palette" || modal.kind === "mission-list";
          keepTabInModal(event, event.currentTarget, pointedRef.current, cycleAll);
          // 내부에서 발생한 Esc만 QuitDialog가 직접 처리한다.
          if (modal.kind === "quit" && event.target !== event.currentTarget) return;
          if (!escapeCloses(event.key, event.defaultPrevented, event.nativeEvent)) return;
          event.preventDefault();
          dismiss();
        }}
      >
        {modal.kind === "close-panes" ? <ClosePanesDialog {...modal} /> : null}
        {modal.kind === "about" ? <AboutDialog version={modal.version} onClose={closeModal} /> : null}
        {modal.kind === "memory-diagnostics" ? <MemoryDiagnosticsDialog report={modal.report} onClose={closeModal} /> : null}
        {modal.kind === "quit" ? <QuitDialog sessions={modal.sessions} /> : null}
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
      onCancel={closeModal}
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

function Palette({ platform }: { platform: Platform }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  // 사용자가 바꾼 단축키를 반영한다 — 팔레트가 옛 조합을 보여 주면 재정의가 아니다.
  const overrides = usePreferences((s) => s.shortcutOverrides);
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
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const queryRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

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
      { label: t("project.title"), keywords: ["workspace", "project", "restore", "작업 공간", "복원", "워크스페이스"], run: () => openModal({ kind: "projects" }) },
      { label: t("menu.native.shortcuts"), keywords: ["?", "help", "도움말"], run: () => openModal({ kind: "shortcut-help" }) },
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
      { label: t("palette.newTab"), run: () => controller.newTab(), shortcut: "new-tab" },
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
      { label: t("palette.layoutEditor"), run: () => useWorkbenchStore.getState().setPage("layout"), shortcut: "layout-editor" },
      { label: t("palette.broadcast"), run: runOnTerminalPage(() => controller.toggleBroadcast()), shortcut: "broadcast-toggle" },
      { label: t("palette.memoryDiagnostics"), run: () => controller.copyMemoryDiagnostics() },
      { label: t("palette.quit"), run: () => controller.requestQuit() },
    ],
    // t는 언어가 바뀌면 새로 바인딩돼 라벨도 다시 계산된다.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- missionEntry는 protocol에서 파생된다.
    [controller, openModal, toggleQueueDrawer, setGraphDrawer, startTabRename, activeTabId, focusedLeafId, t, missionProtocol, runningAutomation],
  );

  const tabs = useWorkbenchStore(s => s.tabs);
  const pane = useWorkbenchStore(s => s.focusedLeafId ? s.panes[s.focusedLeafId] : undefined);
  const client = controller.paletteClient?.(pane?.hostId);
  const session = pane?.phase === "live" && !pane.readOnly ? pane.sessionId ?? undefined : undefined;
  const target = safeCommand([pane?.hostId ?? "local", pane?.title, session?.slice(-8)].filter(Boolean).join(" · "));
  const [view, navigate] = useState<LibraryView>({ scope: "all" });
  const global = view.scope === "all" && !view.edit;
  const search = usePaletteSearch(global ? client : undefined, "all", query);
  const editor = { client, session, target, view, navigate };
  if (view.edit) return <CommandEditor key={JSON.stringify([pane?.hostId, pane?.sessionId])} {...editor} />;
  if (!global) return <CommandLibrary key={view.scope + ":" + pane?.hostId} {...editor} />;
  const sensitive = query === "[redacted]";
  const filtered = sensitive ? [] : commands.filter((c) => paletteCommandMatches(c, query));
  if (!sensitive && query.trim()) {
    for (const tab of tabs) {
      if (tab.kind !== "terminal" || !paletteCommandMatches({ label: safeCommand(tab.title) }, query)) continue;
      filtered.push({ resultId: "tab:" + tab.id, label: t("library.tab", { name: safeCommand(tab.title) }),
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
  const searchStatus = !sensitive && !(search.failed && client) && !filtered.length
    ? t(client && !search.page ? "library.loading" : "library.none") : undefined;
  const reveal = (index: number) => {
    listRef.current?.children[index]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };
  const moveSelection = (step: 1 | -1) => {
    const next = enabled[position + step] ?? activeIndex;
    if (next < 0) return;
    setSelected(paletteResultKey(filtered[next]));
    reveal(next);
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
      <LibraryNav scope="all" navigate={navigate} />
      <label className="palette-query-label" htmlFor="palette-query">{t("palette.aria")}</label>
      <input
        id="palette-query"
        ref={queryRef}
        className="palette-input"
        autoFocus
        placeholder={t("palette.placeholder")}
        value={query}
        aria-invalid={sensitive || undefined}
        aria-errormessage={sensitive ? "palette-query-error" : undefined}
        aria-describedby={sensitive ? "palette-query-error" : updateReason ? "palette-update-reason"
          : searchStatus ? "palette-search-status" : undefined}
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-listbox"
        aria-activedescendant={activeIndex >= 0 ? `palette-option-${activeIndex}` : undefined}
        onChange={(e) => {
          setQuery(safeCommand(e.target.value));
          setSelected(null);
          if (listRef.current) listRef.current.scrollTop = 0;
        }}
      />
      {!query.trim() && !!search.page?.entries.length && <div className="library-pins">
        {search.page.entries.map(entry => <button type="button" key={entry.id} disabled={!entry.pattern}
          onClick={() => navigate({ scope: "templates", edit: entry })}>
          {t("library.pinned")} · {entry.name}
        </button>)}
      </div>}
      {sensitive ? <p role="alert" id="palette-query-error">{t("library.palette_sensitive")}</p> :
        search.failed && client ? <p role="alert">
          {search.failedScope ? t("library.partialError", { scope: t("library." + search.failedScope) }) : t("library.error")}{" "}
          <button type="button" onClick={() => {
            queryRef.current?.focus();
            search.reload();
          }}>{t("library.retry")}</button>
        </p>
          : searchStatus && <p role="status" id="palette-search-status">{searchStatus}</p>}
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
                onMouseMove={() => { if (!cmd.disabled) setSelected(paletteResultKey(cmd)); }}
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
  // 입력으로 찾은 마지막 검색어 — 조합이 끝난 같은 글자가 두 번 들어와도 다음 일치로 넘어가지 않게.
  const typed = useRef("");
  const journalRequest = useRef<object | null>(null);
  const journalResults = feedback?.kind === "results" ? feedback.result : null;
  const invalidRegex = feedback?.kind === "message" && feedback.key === "search.invalidRegex";
  const resultMessage = journalResults && journalSearchStatus(journalResults);
  const status = feedback?.kind === "pending" ? t("search.journal.searching")
    : feedback?.kind === "message" ? t(feedback.key)
      : feedback?.kind === "position" ? t("search.position", { index: feedback.index, count: feedback.count })
        : resultMessage ? t(resultMessage) : null;
  const journalStatus = scope === "journal" && status ? "terminal-search-status" : undefined;
  // 닫으면 스크롤백에 남긴 일치 항목 강조를 지운다.
  useEffect(() => () => controller.clearSearchHighlights(), [controller]);
  const changeScope = (next: typeof scope) => {
    journalRequest.current = null;
    setScope(next);
    setFeedback(null);
    controller.clearSearchHighlights();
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
      <h2 id="search-title"><label htmlFor="terminal-search-query">{t("search.title")}</label></h2>
      <p id="terminal-search-hint" className="muted">{t(scope === "journal" ? "search.journal.hint" : "search.hint")}</p>
      <input
        id="terminal-search-query"
        autoFocus
        className="palette-input"
        value={query}
        placeholder={t("search.placeholder")}
        aria-label={t("search.aria")}
        aria-describedby={invalidRegex || journalStatus ? "terminal-search-hint terminal-search-status" : "terminal-search-hint"}
        aria-invalid={invalidRegex || undefined}
        aria-errormessage={invalidRegex ? "terminal-search-status" : undefined}
        onChange={(e) => {
          journalRequest.current = null;
          setQuery(e.target.value);
          setFeedback(null);
          // 바뀐 검색어에 지난 검색어의 강조가 남지 않게 한다.
          controller.clearSearchHighlights();
          // 조합 중(한글 등)에는 찾지 않는다 — 조합이 끝난 글자로 한 번만.
          const composing = e.nativeEvent instanceof InputEvent && e.nativeEvent.isComposing;
          // 조합을 취소해 원래 검색어로 돌아와도 방금 지운 강조를 다시 그린다.
          if (composing) typed.current = "";
          else if (scope === "scrollback") searchAsTyped(e.target.value, flags);
        }}
        onCompositionEnd={(e) => {
          // WebKit은 조합이 끝난 마지막 input도 조합 중으로 알린다.
          if (scope === "scrollback") searchAsTyped(e.currentTarget.value, flags);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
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
            <button type="button" disabled={!query} onClick={() => run("previous")}>
              {t("search.prev")}
            </button>
            <button type="button" disabled={!query} onClick={() => run("next")}>
              {t("search.next")}
            </button>
          </>
        ) : (
          <button type="button" onClick={() => void runJournal()} disabled={!query.trim()}
            aria-describedby={journalStatus} aria-busy={feedback?.kind === "pending"}
            aria-disabled={!query.trim() || feedback?.kind === "pending"}>
            {t("search.journal.run")}
          </button>
        )}
      </div>
      {status ? <p id="terminal-search-status" className="muted" role="status">{status}</p> : null}
      {scope === "journal" && journalResults ? <JournalSearchResults result={journalResults} term={query.trim()} /> : null}
    </div>
  );
}

function journalSearchStatus(result: SessionSearchResult) {
  const empty = result.matches.length === 0;
  if (result.truncated) return empty ? "search.journal.truncatedEmpty" : "search.journal.truncated";
  return empty ? "search.none" : null;
}

function JournalSearchResults({ result, term }: { result: SessionSearchResult; term: string }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const id = useId();
  const openSessions = useWorkbenchStore(useShallow((s) => new Set(Object.values(s.panes).map((pane) => pane.sessionId))));
  // 기록 검색은 대소문자를 구분하지 않는 문자열 검색이다. 캡처로 원문 표기를 보존한다.
  const literal = term.replace(/[.*+?^${}()[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(${literal})`, "iu");
  return (
    <div className="search-journal-results">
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

function NoticeDialog(props: { message: string }): JSX.Element {
  const { t } = useI18n();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  return (
    <div className="notice-dialog" role="alert">
      <p id="notice-message">{props.message || pasteTooLargeText(PASTE_MAX_BYTES)}</p>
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
        <label className="quit-remember" htmlFor="quit-remember">
          <input type="checkbox" id="quit-remember" aria-describedby="quit-description" checked={remember} disabled={busy !== null} onChange={(e) => setRemember(e.target.checked)} />
          <span>{t("quit.remember")}</span>
        </label>
        <button className="quit-cancel" type="button" aria-keyshortcuts="Escape" autoFocus disabled={busy !== null} onClick={() => controller.cancelQuit()}>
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
      <ul className="resume-agents-list" aria-labelledby="resume-agents-title" ref={list => {
        if (list) list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1;
      }}>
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
  const [remember, setRemember] = useState(false);
  const close = (terminate: boolean) => {
    const state = useWorkbenchStore.getState();
    if (targetKey !== closeTargetKey(leafIds, state.panes)) {
      state.openModal({ kind: "notice", message: t("terminal.close.targetChanged") });
      return;
    }
    if (!closeAllTabs && terminate && remember) usePreferences.getState().setTerminateOnClose(true);
    useWorkbenchStore.getState().closeModal();
    void controller.confirmClosePanes(leafIds, terminate, tabId, closeAllTabs);
  };
  return <div className="close-panes-dialog">
    <h2 id="close-panes-title">{t(closeAllTabs ? "terminal.closeAll.title" : "terminal.close.title")}</h2>
    <p id="close-panes-description">{t(closeAllTabs ? "terminal.closeAll.description" : "terminal.close.description", { n: leafIds.length })}</p>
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
