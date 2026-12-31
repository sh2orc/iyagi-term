/**
 * 배치 편집 화면(04-ui §2-6, Cmd+Shift+G / Ctrl+Shift+G): 그룹(= 탭) 카드 보드와 실행 중인
 * 터미널 목록.
 *
 * 무엇이 어디에 있는지를 한눈에 보고 끌어 놓아 바꾸는 화면이다. 카드 안의 블록은 그 탭의 실제
 * 분할 모양을 줄인 미니맵이라, 블록 가장자리에 놓으면 그 옆에 분할, 가운데에 놓으면 자리
 * 바꾸기 — 탭 화면의 끌어 놓기와 같은 모델(layoutDrag)과 같은 store 동작을 거친다. 놓는 즉시
 * 실제 탭에 반영되고, 그룹을 지워도 터미널은 끄지 않는다(배치 안 됨으로 옮긴다).
 *
 * 끌기 판정은 data 속성으로 한다: 카드 data-layout-tab-id, 블록 data-layout-leaf-id,
 * "+ 새 그룹" data-layout-new-group, 목록 항목 data-layout-roster-session/-leaf.
 */

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useI18n } from "../i18n";
import { useController } from "./controllerContext";
import { ignoreHeldEnter, ignoreSecondClick } from "./confirmGestures";
import { useLayoutGroupHistory } from "./layoutGroupHistory";
import { startLayoutDrag } from "./layoutDragSession";
import { isPosixPath, tailPath } from "./layoutPath";
import { keepTabStops } from "./plainTabStops";
import { useLayoutBoardScroll, useLayoutRosterFilter } from "./workbenchHistory";
import { flushWorkspaceSave, getWorkspaceSaveIssue, subscribeWorkspaceSaveIssue } from "../store/workspaceStorage";
import type { TerminalProjects } from "../store/terminalProjects";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../store/workbenchStore";
import { usePreferences } from "../store/preferences";
import { createQuietPanesSelector } from "../features/automation/quietPanes";
import { isTauri } from "../features/bridge/ipc";
import { AgentIcon } from "../features/terminal/AgentIcon";
import { numberDuplicateLabels } from "../features/terminal/numberDuplicateLabels";
import { layoutTabName } from "../features/terminal/layoutDrag";
import { layoutRoster, type LayoutRoster, type RosterPlaced, type RosterUnplaced } from "../features/terminal/layoutRoster";
import { findLeaf, leafCount, MAX_PANES_PER_TAB, type SplitNode } from "../features/terminal/splitTree";
import { shortcutHint, type Platform } from "../features/terminal/shortcuts";
import { terminalDisplayTitle } from "../features/terminal/shellEnvironment";
import { panePhaseText, workloadStateText } from "../features/monitor/statusStrings";
import "./layoutEditor.css";

function LayoutSaveStatus({ projects }: { projects: TerminalProjects }) {
  const { t } = useI18n();
  const status = useSyncExternalStore(projects.subscribe, projects.layoutSaveStatus, () => null);
  const failed = useSyncExternalStore(projects.subscribe, projects.failed, () => false);
  const issue = useSyncExternalStore(subscribeWorkspaceSaveIssue, getWorkspaceSaveIssue, () => null);
  // 저장 실패를 알리는 아래 표시줄은 이 화면에서 보이지 않는다 — 같은 안내를 여기에 둔다.
  if (failed && !issue) return (
    <small role="status">
      <button type="button" className="layout-save-failed" aria-haspopup="dialog" title={t("project.failed")}
        onClick={event => {
          event.currentTarget.focus({ preventScroll: true });
          useWorkbenchStore.getState().openModal({ kind: "projects" });
        }}>
        {t("project.syncFailed")}
      </button>
    </small>
  );
  return <small role="status">{!issue && status && t(status === "saving" ? "layoutEditor.saving" : "layoutEditor.saved")}</small>;
}

export function LayoutEditorPage(props: { platform: Platform }): JSX.Element {
  // 선택자는 화면이 쥔다 — 모듈에 두면 화면을 닫은 뒤에도 마지막으로 읽은 터미널 목록이 남는다.
  const quietPanes = useMemo(createQuietPanesSelector, []);
  return <QuietPanes.Provider value={quietPanes}><LayoutEditorScreen {...props} /></QuietPanes.Provider>;
}

function LayoutEditorScreen({ platform }: { platform: Platform }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const tabs = useWorkbenchStore((s) => s.tabs);
  const activeTabId = useWorkbenchStore((s) => s.activeTabId);
  const overrides = usePreferences((s) => s.shortcutOverrides);
  // 목록 항목에 손을 올리면 보드에서 그 블록을 짚어 준다.
  const [highlighted, setHighlighted] = useState<string | null>(null);
  // 이름을 고치고 있는 그룹 — "+ 새 그룹"을 누르면 새 그룹이 곧바로 이름 칸을 연다.
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [moveNotice, setMoveNotice] = useState("");
  const history = useLayoutGroupHistory(controller, setMoveNotice);
  const endRename = useCallback(() => setRenamingGroupId(null), []);
  const boardRef = useLayoutBoardScroll();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const pageRef = useRef<HTMLElement>(null);
  const hint = shortcutHint("layout-editor", platform, overrides);
  // 화면을 열면 제목에 초점을 둔다 — 어느 화면인지 읽히고, 숨은 터미널에 입력이 가지 않는다.
  useEffect(() => headingRef.current?.focus(), []);
  useEffect(() => keepTabStops(pageRef.current), []);

  return (
    <main ref={pageRef} className="layout-editor-page" aria-labelledby="layout-editor-title">
      <header className="layout-editor-header">
        <div>
          <h1 id="layout-editor-title" ref={headingRef} tabIndex={-1}>
            {t("layoutEditor.title")}
          </h1>
          <p>{t("layoutEditor.description")}</p>
          {controller.projects && <LayoutSaveStatus projects={controller.projects} />}
        </div>
        <div className="layout-editor-actions">
          <button type="button" title={t("layoutEditor.regroupHint")} onClick={() => controller.regroupByProject()}>
            {t("layoutEditor.regroup")}
          </button>
          <button
            type="button"
            className="layout-editor-return"
            onClick={() => useWorkbenchStore.getState().setPage("terminal")}
          >
            {t("layoutEditor.return")}
            {hint ? <kbd>{hint}</kbd> : null}
          </button>
        </div>
      </header>
      <div className="layout-editor-body">
        <section ref={boardRef} className="layout-board" tabIndex={-1} aria-label={t("layoutEditor.groups")}
          onKeyDown={event => {
            // ×로 지우면 초점이 옆 그룹의 열기(없으면 새 그룹)로 간다 — 누르고 있던 Enter의 반복이 그것을 눌러
            // 편집기를 떠나고 그 그룹의 터미널에 Enter를 넣지 않게 한다.
            ignoreHeldEnter(event);
            history.onKeyDown(event);
          }}>
          {tabs.map((tab, index) => (
            <LayoutGroupCard
              key={tab.id}
              tab={tab}
              tabs={tabs}
              index={index}
              onDelete={history.remove}
              onMoved={setMoveNotice}
              current={tab.id === activeTabId}
              highlighted={highlighted && tab.kind === "terminal" && findLeaf(tab.root, highlighted) ? highlighted : null}
              renaming={renamingGroupId === tab.id}
              onRenameStart={setRenamingGroupId}
              onRenameEnd={endRename}
            />
          ))}
          <button
            type="button"
            className="layout-group-new"
            data-layout-new-group=""
            title={t("layoutEditor.newGroupHint")}
            onClick={() => setRenamingGroupId(controller.newGroup())}
          >
            {t("layoutEditor.newGroup")}
          </button>
        </section>
        <LayoutRosterPanel onHighlight={setHighlighted} />
      </div>
      <span className="layout-move-notice" role="status">{moveNotice}</span>
    </main>
  );
}

interface GroupCardProps {
  tab: TabState;
  tabs: readonly TabState[];
  index: number;
  onDelete: (id: string) => void;
  onMoved: (notice: string) => void;
  /** 터미널 화면에서 보고 있는 탭. */
  current: boolean;
  highlighted: string | null;
  /** 이 그룹의 이름 칸이 열려 있는가(화면이 쥔다 — 새 그룹은 만들자마자 연다). */
  renaming: boolean;
  onRenameStart: (tabId: string) => void;
  onRenameEnd: () => void;
}

const LayoutGroupCard = memo(function LayoutGroupCard({
  tab,
  tabs,
  index,
  onMoved,
  onDelete,
  current,
  highlighted,
  renaming,
  onRenameStart,
  onRenameEnd,
}: GroupCardProps): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const name = layoutTabName(tabs, tab.id);
  const total = tabs.length;
  const moveButton = useRef<HTMLButtonElement | null>(null);
  const renameButton = useRef<HTMLButtonElement | null>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => () => {
    // 터미널 분리가 끝날 때까지 사용자가 다른 곳으로 이동했다면 초점을 가져오지 않는다.
    const button = deleteButton.current;
    if (!button || document.activeElement !== button) return;
    const card = button.closest("article");
    const board = card?.parentElement;
    if (!card || !board) return;
    const position = Array.from(board.children).indexOf(card);
    queueMicrotask(() => {
      if (!board.isConnected || document.activeElement !== document.body) return;
      // 연속 삭제를 피하도록 이웃의 열기에 두고, 그룹이 없으면 새 그룹으로 보낸다.
      const open = board.querySelectorAll<HTMLButtonElement>(".layout-group-open");
      const next = open[position] ?? open[open.length - 1] ?? board.querySelector<HTMLButtonElement>("[data-layout-new-group]");
      next?.focus();
    });
  }, []);
  const restoreRenameFocus = useRef(false);
  useEffect(() => {
    if (renaming || !restoreRenameFocus.current) return;
    restoreRenameFocus.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    renameButton.current?.focus({ preventScroll: true });
  }, [renaming]);
  const endRename = () => {
    restoreRenameFocus.current = true;
    onRenameEnd();
  };
  useLayoutEffect(() => {
    const button = moveButton.current;
    if (!button) return;
    moveButton.current = null;
    // 끝에 닿으면 같은 카드에서 계속 쓸 수 있는 반대쪽 버튼으로 옮긴다.
    const target = button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>("button:enabled") : button;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index]);

  const move = (button: HTMLButtonElement, toIndex: number) => {
    if (!controller.applyLayoutDrop({ kind: "reorder-tab", tabId: tab.id, toIndex })) return;
    moveButton.current = button;
    onMoved(t("layoutEditor.group.moved", { name, position: toIndex + 1, total }));
  };
  const earlier = t("layoutEditor.group.earlier", { name });
  const later = t("layoutEditor.group.later", { name });
  const order = total > 1 && (
    <div className="layout-group-order" onKeyDown={event => {
      // 끝에서 반대쪽 버튼으로 초점이 옮겨져도 누르고 있던 Enter로 이동을 되돌리지 않는다.
      if (event.key === "Enter" && event.repeat) event.preventDefault();
    }}>
      <button type="button" disabled={index === 0} aria-label={earlier} title={earlier}
        onClick={event => move(event.currentTarget, index - 1)}>←</button>
      <span>{index + 1} / {total}</span>
      <button type="button" disabled={index === total - 1} aria-label={later} title={later}
        onClick={event => move(event.currentTarget, index + 1)}>→</button>
    </div>
  );
  const startCardDrag = (event: ReactPointerEvent<HTMLElement>) =>
    startLayoutDrag(event, { kind: "tab", tabId: tab.id }, controller, "editor");
  const open = () => {
    const store = useWorkbenchStore.getState();
    store.setActiveTab(tab.id);
    store.setPage("terminal");
  };

  const groupLabel = `${index + 1}. ${name}`;
  const openButton = (
    <button type="button" className="layout-group-open" title={t("layoutEditor.group.openHint")}
      aria-current={current ? "true" : undefined}
      aria-label={`${t("layoutEditor.group.open")} · ${groupLabel}`} onClick={open}>
      {t("layoutEditor.group.open")}
    </button>
  );
  // mission·agent-view 탭은 순서만 바꾼다 — 터미널을 담거나 내보내지 않는다(05 §2).
  if (tab.kind !== "terminal") {
    return (
      <article className={`layout-group layout-group-mission${current ? " current" : ""}`} data-layout-tab-id={tab.id}>
        <header className="layout-group-head" onPointerDown={startCardDrag}>
          <span className="layout-group-grip" aria-hidden="true" />
          <span className="layout-group-name">
            <span className="layout-group-title">{name}</span>
          </span>
          {openButton}
        </header>
        <p className="layout-group-note">{t("layoutEditor.group.mission")}</p>
        {order}
      </article>
    );
  }

  const count = leafCount(tab.root);
  const deleteLabel = t("layoutEditor.group.delete", { name, position: index + 1 });
  return (
    <article className={`layout-group${current ? " current" : ""}`} data-layout-tab-id={tab.id}>
      <header
        className="layout-group-head"
        title={renaming ? undefined : t("layoutEditor.group.renameHint")}
        onPointerDown={renaming ? undefined : startCardDrag}
      >
        <span className="layout-group-grip" aria-hidden="true" />
        {renaming ? (
          <GroupNameEditor
            value={name}
            label={t("layoutEditor.group.rename")}
            onCommit={(title) => {
              // 공백뿐인 이름은 store가 거절해 원래 이름을 지킨다(탭 이름 편집과 같다).
              useWorkbenchStore.getState().renameTab(tab.id, title);
              endRename();
            }}
            onCancel={endRename}
          />
        ) : (
          <span className="layout-group-name">
            <span className="layout-group-title" onDoubleClick={() => onRenameStart(tab.id)}>
              {name}
            </span>
            <button
              ref={renameButton}
              type="button"
              className="layout-group-rename"
              aria-label={`${t("layoutEditor.group.renameButton")} · ${groupLabel}`}
              title={t("layoutEditor.group.renameButton")}
              onClick={() => onRenameStart(tab.id)}
            >
              ✎
            </button>
          </span>
        )}
        {current ? <span className="layout-group-current">{t("layoutEditor.group.current")}</span> : null}
        <span className={`layout-group-count${count >= MAX_PANES_PER_TAB ? " full" : ""}`}>
          {count}/{MAX_PANES_PER_TAB}
        </span>
        {openButton}
        <button
          ref={deleteButton}
          type="button"
          className="layout-group-delete"
          aria-label={deleteLabel}
          title={deleteLabel}
          // 지우면 옆 그룹의 ×가 이 자리로 온다 — 같은 두 번 누르기·두드리기의 나머지가 그 그룹까지 지우지 않게 한다.
          onClickCapture={ignoreSecondClick}
          onClick={() => onDelete(tab.id)}
        >
          ×
        </button>
      </header>
      <div className="layout-group-body">
        {tab.root ? (
          <LayoutMiniNode node={tab.root} tabId={tab.id} highlighted={highlighted} />
        ) : (
          <p className="layout-group-empty">{t("layoutEditor.group.empty")}</p>
        )}
      </div>
      {order}
    </article>
  );
});

/** 분할 미니맵: 탭의 실제 분할 모양·비율을 그대로 줄인다. */
function LayoutMiniNode(props: { node: SplitNode; tabId: string; highlighted: string | null }): JSX.Element {
  const { node, tabId, highlighted } = props;
  if (node.kind === "leaf") {
    return <LayoutBlock leafId={node.id} tabId={tabId} highlighted={highlighted === node.id} />;
  }
  const firstGrow = Math.max(1, Math.round(node.ratio * 1000));
  const secondGrow = Math.max(1, Math.round((1 - node.ratio) * 1000));
  return (
    <div className={`layout-mini-split ${node.axis}`}>
      <div className="layout-mini-slot" style={{ flexGrow: firstGrow }}>
        <LayoutMiniNode node={node.first} tabId={tabId} highlighted={highlighted} />
      </div>
      <div className="layout-mini-slot" style={{ flexGrow: secondGrow }}>
        <LayoutMiniNode node={node.second} tabId={tabId} highlighted={highlighted} />
      </div>
    </div>
  );
}

// 작업 중인 CLI는 제목 맨 앞 스피너를 초당 한 번 바꾼다. 블록의 글이 바뀔 때마다 WebKit은 보드의 카드 전체를 다시
// 배치하고 칠한다(행 높이가 내용으로 정해지는 격자라서) — 작업 중인 터미널 128개에서 프레임이 밀렸다. 보드와 목록이
// 같은 목록을 읽어 스피너 프레임과 사용량 표본은 건너뛰고, 두 곳의 제목이 늘 같게 한다.
// 화면 밖에서 그리면 걸러내지 않은 목록을 읽는다.
const QuietPanes = createContext<ReturnType<typeof createQuietPanesSelector>>((state) => state.panes);

function LayoutBlock(props: { leafId: string; tabId: string; highlighted: boolean }): JSX.Element {
  const { leafId, tabId, highlighted } = props;
  const controller = useController();
  const quietPanes = useContext(QuietPanes);
  const pane = useWorkbenchStore((s) => quietPanes(s)[leafId]);
  const focused = useWorkbenchStore((s) => s.focusedLeafId === leafId);
  return (
    <LayoutBlockView
      leafId={leafId}
      pane={pane ?? null}
      focused={focused}
      highlighted={highlighted}
      onPointerDown={(event) => startLayoutDrag(event, { kind: "pane", leafId }, controller, "editor")}
      onOpen={() => openPlacedTerminal(tabId, leafId)}
    />
  );
}

/** 배치된 터미널로 바로 간다 — 블록·목록 항목을 두 번 누르거나, 키보드로 골라 Enter·Space를 누를 때. */
function openPlacedTerminal(tabId: string, leafId: string): void {
  const store = useWorkbenchStore.getState();
  store.setActiveTab(tabId);
  store.focusPane(leafId);
  store.setPage("terminal");
}

/** 끌기만 되던 블록·목록 항목을 키보드로도 연다(button 역할의 Enter·Space). */
function openOnActivationKey(open: () => void) {
  return (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    event.preventDefault();
    if (event.repeat) return;
    open();
  };
}

export interface LayoutBlockViewProps {
  leafId: string;
  pane: PaneMeta | null;
  focused: boolean;
  highlighted: boolean;
  onPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onOpen?: () => void;
}

/** 블록 하나(시험이 store 없이 그릴 수 있게 값만 받는다). */
export function LayoutBlockView({ leafId, pane, focused, highlighted, onPointerDown, onOpen }: LayoutBlockViewProps): JSX.Element {
  const { t } = useI18n();
  const phase = pane?.phase ?? "starting";
  const title = pane ? terminalDisplayTitle(pane.title) : leafId;
  return (
    <div
      className={`layout-block phase-${phase}${focused ? " focused" : ""}${highlighted ? " highlighted" : ""}`}
      data-layout-leaf-id={leafId}
      title={t("layoutEditor.block.hint")}
      role={onOpen ? "button" : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onKeyDown={onOpen ? openOnActivationKey(onOpen) : undefined}
      onPointerDown={onPointerDown}
      onDoubleClick={onOpen}
    >
      <span className="layout-block-title">
        {pane?.agent ? <AgentIcon agent={pane.agent.agent} /> : null}
        {title}
      </span>
      <span className="layout-block-meta">
        {phase !== "live" ? <span className={`layout-block-state state-${phase}`}>{panePhaseText(phase)}</span> : null}
        {pane?.cwd ? <span className="layout-block-cwd">{tailPath(pane.cwd)}</span> : null}
      </span>
    </div>
  );
}

// 보드의 강조만 바뀔 때 목록 전체를 다시 그리지 않는다.
const LayoutRosterPanel = memo(function LayoutRosterPanel({ onHighlight }: { onHighlight: (leafId: string | null) => void }): JSX.Element {
  const controller = useController();
  const tabs = useWorkbenchStore((s) => s.tabs);
  const quietPanes = useContext(QuietPanes);
  const panes = useWorkbenchStore(quietPanes);
  const workloads = useWorkbenchStore((s) => s.workloads);
  const workloadMemory = useWorkbenchStore((s) => s.workloadMemory);
  const roster = useMemo(
    () => layoutRoster({ tabs, panes, workloads, workloadMemory }),
    [tabs, panes, workloads, workloadMemory],
  );
  return (
    <LayoutRosterView
      roster={roster}
      onHighlight={onHighlight}
      onPlacedPointerDown={(leafId, event) => startLayoutDrag(event, { kind: "pane", leafId }, controller, "editor")}
      onUnplacedPointerDown={(item, event) =>
        startLayoutDrag(event, { kind: "session", sessionId: item.sessionId, workloadId: item.workloadId }, controller, "editor")
      }
      onOpenPlaced={(item) => openPlacedTerminal(item.tabId, item.leafId)}
      onOpenUnplaced={(item) => {
        const store = useWorkbenchStore.getState();
        if (controller.attachSessionAt(item.sessionId, item.workloadId, { kind: "new-tab", atIndex: store.tabs.length })) {
          store.setPage("terminal");
        }
      }}
    />
  );
});

export interface LayoutRosterViewProps {
  roster: LayoutRoster;
  onHighlight?: (leafId: string | null) => void;
  onPlacedPointerDown?: (leafId: string, event: ReactPointerEvent<HTMLLIElement>) => void;
  onUnplacedPointerDown?: (item: RosterUnplaced, event: ReactPointerEvent<HTMLLIElement>) => void;
  onOpenUnplaced?: (item: RosterUnplaced) => void;
  /** 배치된 터미널로 간다(두 번 누르기·Enter·Space) — 보드의 블록과 같다. */
  onOpenPlaced?: (item: RosterPlaced) => void;
}

// 검색어가 바뀌어도 결과에 남은 터미널의 경로와 버튼 문구는 그대로 쓴다.
const UnplacedRow = memo(function UnplacedRow({ item, t, openLabel, onUnplacedPointerDown, onOpenUnplaced }:
  Pick<LayoutRosterViewProps, "onUnplacedPointerDown" | "onOpenUnplaced"> & {
    item: RosterUnplaced;
    openLabel?: string;
    t: ReturnType<typeof useI18n>["t"];
  }) {
  return (
    <li
      className="layout-roster-item unplaced"
      data-layout-roster-session={item.sessionId}
      title={item.cwd}
      onPointerDown={onUnplacedPointerDown ? (event) => onUnplacedPointerDown(item, event) : undefined}
    >
      <span className="layout-roster-title">
        {item.agent ? <AgentIcon agent={item.agent.agent} /> : null}
        {item.title}
      </span>
      <span className="layout-roster-meta">
        <span className={`layout-roster-state layout-block-state state-${item.state.toLowerCase()}`}>
          {workloadStateText(item.state)}
        </span>
        {tailPath(item.cwd)}
      </span>
      {onOpenUnplaced && (
        <button
          type="button"
          className="layout-roster-open"
          tabIndex={0}
          aria-label={openLabel}
          onClick={() => onOpenUnplaced(item)}
        >
          {t("layoutEditor.roster.openInNewTab")}
        </button>
      )}
    </li>
  );
});

/**
 * 오른쪽 목록: 배치 안 됨(끌어 넣으면 다시 붙는다)을 먼저, 그다음 배치됨(끌면 원래 자리에서
 * 옮겨진다). 둘 다 끌 수 있고, 같은 터미널이 두 목록에 겹치지 않는다(layoutRoster).
 */
export function LayoutRosterView({ roster, onHighlight, onPlacedPointerDown, onUnplacedPointerDown, onOpenUnplaced, onOpenPlaced }: LayoutRosterViewProps): JSX.Element {
  const { t } = useI18n();
  const [filter, setFilter] = useLayoutRosterFilter();
  const composing = useRef(false);
  // macOS가 만든 한글 폴더 이름(cwd·제목)은 자모가 풀린 NFD로 온다 — 입력기 검색어(NFC)와 같은 글자인데 못 찾았다.
  const query = filter.trim().normalize("NFC").toLowerCase();
  const matches = (text: string | null, needle = query) => text?.normalize("NFC").toLowerCase().includes(needle) ?? false;
  // 경로 검색에만 화면의 구분자를 쓴다. UNC의 앞 두 구분자와 툴팁의 원본 경로는 유지한다.
  const pathQuery = query.replaceAll("\\", "/");
  const checkShortPath = pathQuery.includes("/") || pathQuery.includes("…");
  const matchesFolder = (path: string, needle: string) => {
    // 검색어 끝의 구분자를 유지해 api/가 api-old까지 찾지 않도록 한다.
    const folder = needle.endsWith("/") && !path.endsWith("/") ? path + "/" : path;
    return matches(folder, needle);
  };
  // 같은 폴더에서 실행 중인 작업끼리 이번 검색의 경로 비교 결과를 공유한다.
  const pathMatches = new Map<string, boolean>();
  const matchesPath = (path: string | null) => {
    if (!path || !checkShortPath) return matches(path);
    const cached = pathMatches.get(path);
    if (cached !== undefined) return cached;
    const posix = isPosixPath(path);
    const normalized = posix ? path : path.replaceAll("\\", "/");
    const needle = posix ? query : pathQuery;
    const matched = matchesFolder(normalized, needle) || matchesFolder(tailPath(normalized), needle);
    pathMatches.set(path, matched);
    return matched;
  };
  const placed = query
    ? roster.placed.filter((item) =>
      matches(item.title) || matchesPath(item.cwd) || matches(item.tabTitle) || matches(panePhaseText(item.phase)))
    : roster.placed;
  const unplaced = query
    ? roster.unplaced.filter((item) => matches(item.title) || matchesPath(item.cwd) || matches(workloadStateText(item.state)))
    : roster.unplaced;
  // 큰 목록은 검색어를 지울 때 행을 다시 마운트하지 않고 표시 여부만 바꾼다.
  const rows = roster.unplaced.length >= 500 ? roster.unplaced : unplaced;
  // 검색 결과가 줄어도 같은 세션의 경로와 번호는 전체 목록 기준으로 유지한다.
  const openLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { title } of roster.unplaced) counts.set(title, (counts.get(title) ?? 0) + 1);
    const labels = new Map<string, string>();
    for (const { sessionId, title, cwd } of roster.unplaced) {
      const action = t("layoutEditor.roster.openTerminalInNewTab", { title });
      labels.set(sessionId, counts.get(title) === 1 || !cwd ? action : `${action} · ${cwd}`);
    }
    return numberDuplicateLabels(labels);
  }, [roster.unplaced, t]);
  const rowElements = useMemo(() => rows.map((item) => (
    <UnplacedRow key={item.sessionId} item={item} t={t} openLabel={openLabels.get(item.sessionId)}
      onUnplacedPointerDown={onUnplacedPointerDown} onOpenUnplaced={onOpenUnplaced} />
  )), [rows, t, openLabels, onUnplacedPointerDown, onOpenUnplaced]);
  const syncVisibility = useCallback((list: HTMLUListElement | null) => {
    if (!list) return;
    const visible = rows === unplaced ? null : new Set(unplaced);
    rows.forEach((item, index) => {
      const row = list.children[index] as HTMLLIElement;
      const hidden = visible !== null && !visible.has(item);
      if (row.hidden !== hidden) row.hidden = hidden;
    });
  }, [rows, unplaced]);
  return (
    <aside className="layout-roster" aria-label={t("layoutEditor.roster.title")}>
      <h2>
        {t("layoutEditor.roster.title")}
        <span className="layout-roster-count">{placed.length + unplaced.length}</span>
      </h2>
      <p className="layout-roster-hint">{t("layoutEditor.roster.hint")}</p>
      <input
        className="layout-roster-filter"
        type="search"
        aria-label={t("layoutEditor.roster.filter")}
        placeholder={t("layoutEditor.roster.filter")}
        value={filter}
        onChange={(event) => setFilter(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={event => {
          if (event.key !== "Escape" || !filter || event.defaultPrevented || composing.current ||
              event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          // 검색어가 있을 때는 화면을 닫기 전에 전체 목록부터 복원한다.
          event.preventDefault();
          setFilter("");
        }}
      />
      {query && placed.length + unplaced.length === 0 && (
        <p className="layout-roster-empty" role="status">{t("layoutEditor.roster.noMatches")}</p>
      )}
      <section className="layout-roster-section" aria-label={t("layoutEditor.roster.unplaced")} hidden={!!query && unplaced.length === 0}>
        <h3>
          {t("layoutEditor.roster.unplaced")}
          <span className="layout-roster-count">{unplaced.length}</span>
        </h3>
        {rows.length === 0 ? (
          <p className="layout-roster-empty">{t("layoutEditor.roster.unplacedEmpty")}</p>
        ) : (
          <>
            <p className="layout-roster-note">{t("layoutEditor.roster.unplacedHint")}</p>
            <ul ref={syncVisibility}>{rowElements}</ul>
          </>
        )}
      </section>
      <section className="layout-roster-section" aria-label={t("layoutEditor.roster.placed")} hidden={!!query && placed.length === 0}>
        <h3>
          {t("layoutEditor.roster.placed")}
          <span className="layout-roster-count">{placed.length}</span>
        </h3>
        {placed.length === 0 ? (
          <p className="layout-roster-empty">{t("layoutEditor.roster.placedEmpty")}</p>
        ) : (
          <ul>
            {placed.map((item) => (
              <li
                key={item.leafId}
                className={`layout-roster-item phase-${item.phase}`}
                data-layout-roster-leaf={item.leafId}
                title={item.cwd ?? undefined}
                onPointerDown={onPlacedPointerDown ? (event) => onPlacedPointerDown(item.leafId, event) : undefined}
                onPointerEnter={onHighlight ? () => onHighlight(item.leafId) : undefined}
                onPointerLeave={onHighlight ? () => onHighlight(null) : undefined}
                // 키보드로 고르면 손을 올린 것처럼 보드의 블록을 짚는다.
                onFocus={onHighlight ? event => {
                  onHighlight(item.leafId);
                  event.currentTarget.closest(".layout-editor-body")
                    ?.querySelector(`[data-layout-leaf-id="${CSS.escape(item.leafId)}"]`)
                    ?.scrollIntoView({ block: "nearest", inline: "nearest" });
                } : undefined}
                onBlur={onHighlight ? () => onHighlight(null) : undefined}
                role={onOpenPlaced ? "button" : undefined}
                tabIndex={onOpenPlaced ? 0 : undefined}
                onKeyDown={onOpenPlaced ? openOnActivationKey(() => onOpenPlaced(item)) : undefined}
                onDoubleClick={onOpenPlaced ? () => onOpenPlaced(item) : undefined}
              >
                <span className="layout-roster-title">
                  {item.agent ? <AgentIcon agent={item.agent.agent} /> : null}
                  {item.title}
                </span>
                <span className="layout-roster-meta">
                  <span className={`layout-roster-state layout-block-state state-${item.phase}`}>
                    {panePhaseText(item.phase)}
                  </span>
                  <span className="layout-roster-chip">{item.tabTitle}</span>
                  {item.cwd ? tailPath(item.cwd) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}

interface GroupNameEditorProps {
  value: string;
  label: string;
  onCommit: (next: string) => void;
  onCancel: () => void;
}

/** 그룹(탭) 이름 편집 칸 — 탭 바의 이름 편집과 같은 규칙(전체 선택·Enter 확정·Esc 취소). */
function GroupNameEditor({ value, label, onCommit, onCancel }: GroupNameEditorProps): JSX.Element {
  // 표시명은 원본 셸 명령을 줄인 값일 수 있다. 그대로 닫으면 직접 지정한 이름으로 저장하지 않는다.
  const initialName = useRef(value);
  const composing = useRef(false);
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);
  // 확정·취소 뒤 칸이 사라지며 오는 blur가 이름을 다시 확정하지 않게 한다.
  const settledRef = useRef(false);
  useEffect(() => inputRef.current?.select(), []);
  const settle = (commit: boolean) => {
    if (settledRef.current) return;
    settledRef.current = true;
    if (commit && draft.trim() !== initialName.current.trim()) onCommit(draft);
    else onCancel();
  };
  const settleRef = useRef(settle);
  useLayoutEffect(() => { settleRef.current = settle; });
  useLayoutEffect(() => {
    // 새로고침 시 공통 pagehide 저장이 먼저 실행될 수 있어 이름 확정 뒤 다시 비운다.
    const finish = () => {
      settleRef.current(true);
      flushWorkspaceSave();
    };
    // Chromium은 창 이벤트를 등록 순서로 불러 워크벤치의 beforeunload 저장 검사가 먼저 끝난다. 이름을 확정한 뒤 다시 검사한다.
    const commitName = (event: BeforeUnloadEvent) => {
      settleRef.current(true);
      flushWorkspaceSave();
      if (isTauri() || !getWorkspaceSaveIssue()) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", commitName);
    window.addEventListener("pagehide", finish);
    return () => {
      window.removeEventListener("beforeunload", commitName);
      window.removeEventListener("pagehide", finish);
      // 뒤로 가기로 화면이 사라지면 blur가 생략된다.
      if (useWorkbenchStore.getState().page !== "layout") settleRef.current(true);
    };
  }, []);
  return (
    <input
      ref={inputRef}
      className="layout-group-title-input"
      autoFocus
      value={draft}
      aria-label={label}
      onChange={(event) => setDraft(event.target.value)}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
      onBlur={() => settle(true)}
      onKeyDown={(event) => {
        // 창 단축키(Esc = 터미널로 돌아가기)로 새지 않게 막는다.
        event.stopPropagation();
        // 조합 확정·취소는 IME에 맡긴다. WebKit은 compositionend 뒤에 229를 보낼 수 있다.
        if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter" || event.key === "Escape") {
          // 초점이 돌아간 이름 변경 버튼이 같은 Enter로 다시 눌리지 않게 한다.
          event.preventDefault();
          settle(event.key === "Enter");
        }
      }}
    />
  );
}
