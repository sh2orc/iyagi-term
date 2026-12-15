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
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useI18n } from "../i18n";
import { useController } from "./controllerContext";
import { startLayoutDrag } from "./layoutDragSession";
import { tailPath } from "./layoutPath";
import { useWorkbenchStore, type PaneMeta, type TabState } from "../store/workbenchStore";
import { usePreferences } from "../store/preferences";
import { AgentIcon } from "../features/terminal/AgentIcon";
import { layoutTabName } from "../features/terminal/layoutDrag";
import { layoutRoster, type LayoutRoster, type RosterPlaced, type RosterUnplaced } from "../features/terminal/layoutRoster";
import { leafCount, MAX_PANES_PER_TAB, type SplitNode } from "../features/terminal/splitTree";
import { shortcutHint, type Platform } from "../features/terminal/shortcuts";
import { terminalDisplayTitle } from "../features/terminal/shellEnvironment";
import { panePhaseText, workloadStateText } from "../features/monitor/statusStrings";
import "./layoutEditor.css";

export function LayoutEditorPage({ platform }: { platform: Platform }): JSX.Element {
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
  const endRename = useCallback(() => setRenamingGroupId(null), []);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const hint = shortcutHint("layout-editor", platform, overrides);
  // 화면을 열면 제목에 초점을 둔다 — 어느 화면인지 읽히고, 숨은 터미널에 입력이 가지 않는다.
  useEffect(() => headingRef.current?.focus(), []);

  return (
    <main className="layout-editor-page" aria-labelledby="layout-editor-title">
      <header className="layout-editor-header">
        <div>
          <h1 id="layout-editor-title" ref={headingRef} tabIndex={-1}>
            {t("layoutEditor.title")}
          </h1>
          <p>{t("layoutEditor.description")}</p>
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
        <section className="layout-board" aria-label={t("layoutEditor.groups")}>
          {tabs.map((tab, index) => (
            <LayoutGroupCard
              key={tab.id}
              tab={tab}
              tabs={tabs}
              index={index}
              onMoved={setMoveNotice}
              current={tab.id === activeTabId}
              highlighted={highlighted}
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
    button.closest("article")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const move = (button: HTMLButtonElement, toIndex: number) => {
    if (!controller.applyLayoutDrop({ kind: "reorder-tab", tabId: tab.id, toIndex })) return;
    moveButton.current = button;
    onMoved(t("layoutEditor.group.moved", { name, position: toIndex + 1, total }));
  };
  const earlier = t("layoutEditor.group.earlier", { name });
  const later = t("layoutEditor.group.later", { name });
  const order = total > 1 && (
    <div className="layout-group-order">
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

  // mission·agent-view 탭은 순서만 바꾼다 — 터미널을 담거나 내보내지 않는다(05 §2).
  if (tab.kind !== "terminal") {
    return (
      <article className={`layout-group layout-group-mission${current ? " current" : ""}`} data-layout-tab-id={tab.id}>
        <header className="layout-group-head" onPointerDown={startCardDrag}>
          <span className="layout-group-grip" aria-hidden="true" />
          <span className="layout-group-name">
            <span className="layout-group-title">{name}</span>
          </span>
          <button type="button" className="layout-group-open" title={t("layoutEditor.group.openHint")} onClick={open}>
            {t("layoutEditor.group.open")}
          </button>
        </header>
        <p className="layout-group-note">{t("layoutEditor.group.mission")}</p>
        {order}
      </article>
    );
  }

  const count = leafCount(tab.root);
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
              aria-label={t("layoutEditor.group.renameButton")}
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
        <button type="button" className="layout-group-open" title={t("layoutEditor.group.openHint")} onClick={open}>
          {t("layoutEditor.group.open")}
        </button>
        <button
          type="button"
          className="layout-group-delete"
          aria-label={t("layoutEditor.group.delete")}
          title={t("layoutEditor.group.delete")}
          onClick={() => void controller.ungroupTab(tab.id)}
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

function LayoutBlock(props: { leafId: string; tabId: string; highlighted: boolean }): JSX.Element {
  const { leafId, tabId, highlighted } = props;
  const controller = useController();
  const pane = useWorkbenchStore((s) => s.panes[leafId]);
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
  const panes = useWorkbenchStore((s) => s.panes);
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

/**
 * 오른쪽 목록: 배치 안 됨(끌어 넣으면 다시 붙는다)을 먼저, 그다음 배치됨(끌면 원래 자리에서
 * 옮겨진다). 둘 다 끌 수 있고, 같은 터미널이 두 목록에 겹치지 않는다(layoutRoster).
 */
export function LayoutRosterView({ roster, onHighlight, onPlacedPointerDown, onUnplacedPointerDown, onOpenUnplaced, onOpenPlaced }: LayoutRosterViewProps): JSX.Element {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  // macOS가 만든 한글 폴더 이름(cwd·제목)은 자모가 풀린 NFD로 온다 — 입력기 검색어(NFC)와 같은 글자인데 못 찾았다.
  const query = filter.trim().normalize("NFC").toLowerCase();
  const matches = (text: string | null) => text?.normalize("NFC").toLowerCase().includes(query);
  // 축약 경로는 Windows에서도 …/폴더/이름으로 보인다. 표시할 때 추가되는 문자만 별도로 확인한다.
  const checkShortPath = query.includes("/") || query.includes("…");
  const matchesPath = (path: string | null) => matches(path) || (checkShortPath && path !== null && matches(tailPath(path)));
  const placed = query
    ? roster.placed.filter((item) =>
      matches(item.title) || matchesPath(item.cwd) || matches(item.tabTitle) || matches(panePhaseText(item.phase)))
    : roster.placed;
  const unplaced = query
    ? roster.unplaced.filter((item) => matches(item.title) || matchesPath(item.cwd) || matches(workloadStateText(item.state)))
    : roster.unplaced;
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
      />
      {query && placed.length + unplaced.length === 0 && (
        <p className="layout-roster-empty" role="status">{t("layoutEditor.roster.noMatches")}</p>
      )}
      <section className="layout-roster-section" aria-label={t("layoutEditor.roster.unplaced")} hidden={!!query && unplaced.length === 0}>
        <h3>
          {t("layoutEditor.roster.unplaced")}
          <span className="layout-roster-count">{unplaced.length}</span>
        </h3>
        {unplaced.length === 0 ? (
          <p className="layout-roster-empty">{t("layoutEditor.roster.unplacedEmpty")}</p>
        ) : (
          <>
            <p className="layout-roster-note">{t("layoutEditor.roster.unplacedHint")}</p>
            <ul>
              {unplaced.map((item) => (
                <li
                  key={item.sessionId}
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
                      aria-label={t("layoutEditor.roster.openTerminalInNewTab", { title: item.title })}
                      onClick={() => onOpenUnplaced(item)}
                    >
                      {t("layoutEditor.roster.openInNewTab")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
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
                onFocus={onHighlight ? () => onHighlight(item.leafId) : undefined}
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
  return (
    <input
      ref={inputRef}
      className="layout-group-title-input"
      autoFocus
      value={draft}
      aria-label={label}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => settle(true)}
      onKeyDown={(event) => {
        // 창 단축키(Esc = 터미널로 돌아가기)로 새지 않게 막는다.
        event.stopPropagation();
        // 조합 확정·취소는 IME에 맡긴다. WebKit은 compositionend 뒤에 229를 보낼 수 있다.
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter") settle(true);
        else if (event.key === "Escape") settle(false);
      }}
    />
  );
}
