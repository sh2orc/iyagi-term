/**
 * "어느 탭으로?" 대화상자(04-ui.md §2-5) — pane 이동과 탭 합치기가 같은
 * 화면을 쓴다. 고르는 것이 대상 탭 하나로 같고, 막히는 이유(탭당 창 상한)도
 * 같은 규칙이라 화면을 둘로 나눌 이유가 없다.
 *
 * 행을 만드는 규칙은 순수 함수(moveTargets)로 빼 두었다 — 이 환경에는 DOM이
 * 없어 클릭을 흉내 낼 수 없으므로, 목록·비활성 사유 계약은 그 함수로
 * 시험한다(AgentSessionsDialog의 agentSessionActions와 같은 갈래).
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { formatHostLabel } from "../features/hosts/HostSelect";
import { abbreviateHome } from "../features/terminal/displayPath";
import { listLeaves } from "../features/terminal/splitTree";
import { safePath } from "../store/metadata";
import { useI18n } from "../i18n";
import { menuTypeAheadIndex } from "./ActionMenu";
import { useController } from "./controllerContext";
import { useWorkbenchStore } from "../store/workbenchStore";
import { pointerMoved } from "./pointerMoved";
import { moveTargets, type MoveTargetModal, type MoveTargetReason, type MoveTargetRow } from "./moveTargets";

export function MoveTargetDialog({ modal }: { modal: MoveTargetModal }): JSX.Element {
  const { t } = useI18n();
  const controller = useController();
  const closeModal = useWorkbenchStore((s) => s.closeModal);
  const tabs = useWorkbenchStore((s) => s.tabs);
  const manager = controller.hostManager;
  const hosts = useSyncExternalStore(
    listener => manager?.subscribe(listener) ?? (() => undefined),
    () => manager?.hosts(),
    () => undefined,
  );
  const hostLabels = useMemo(() => new Map(hosts?.map(host =>
    [host.host_id, formatHostLabel(host, hosts, [t("hosts.local")])] as const)), [hosts, t]);
  const newTabLabel = t("moveTarget.newTab");
  const rows = useMemo(() => {
    const leaves = new Map(tabs.map(tab => [tab.id, tab.kind === "terminal" ? listLeaves(tab.root).map(leaf => leaf.id) : []]));
    return moveTargets({ tabs }, modal).map(row => ({
      ...row,
      leafIds: row.tabId ? leaves.get(row.tabId) ?? [] : [],
      label: row.kind === "new" ? newTabLabel : row.title,
    }));
  }, [tabs, modal, newTabLabel]);
  // 처음 선택은 고를 수 있는 첫 행 — Enter 한 번으로 끝나는 흔한 경우를 위해.
  // null은 '새 탭', undefined는 선택 없음이다.
  const [selectedTabId, setSelectedTabId] = useState(() => rows.find((row) => !row.disabled)?.tabId);
  const selectedIndex = rows.findIndex((row) => row.tabId === selectedTabId && !row.disabled);
  const listRef = useRef<HTMLUListElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const keyboardSelection = useRef(true);

  // 마지막 대상이 사라져 목록이 제거돼도 초점을 모달 안에 유지한다.
  const empty = rows.length === 0;
  useEffect(() => {
    if (empty) cancelRef.current?.focus();
    else if (document.activeElement !== cancelRef.current) listRef.current?.focus();
  }, [empty]);
  function revealOption(index: number) {
    listRef.current?.children[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  useEffect(() => {
    // Focus stays on the listbox, so the browser won't reveal its active option.
    if (keyboardSelection.current && selectedIndex >= 0) {
      revealOption(selectedIndex);
    }
  }, [selectedIndex]);

  const hover = useCallback((tabId: string | null) => {
    keyboardSelection.current = false;
    setSelectedTabId(tabId);
  }, []);

  const pick = useCallback((index: number): void => {
    const row = rows[index];
    if (!row || row.disabled) return;
    // 먼저 닫는다 — 아래 동작은 실패하면 스스로 토스트를 띄운다.
    closeModal();
    if (modal.kind === "move-pane") {
      if (row.kind === "new") controller.detachPaneToNewTab(modal.leafId);
      else if (row.tabId) controller.movePaneToTab(modal.leafId, row.tabId);
      return;
    }
    if (row.tabId) controller.mergeTabs(modal.tabId, row.tabId);
  }, [rows, closeModal, modal, controller]);

  return (
    <div className="move-target-dialog">
      <h2 id="move-target-title">{t(modal.kind === "move-pane" ? "moveTarget.paneTitle" : "moveTarget.tabTitle")}</h2>
      <p className="muted" id="move-target-hint">{t(empty ? "moveTarget.empty" : "moveTarget.hint")}</p>
      {!empty ? (
        <ul
          ref={listRef}
          className="palette-list move-target-list"
          role="listbox"
          aria-label={t("moveTarget.aria")}
          aria-describedby="move-target-hint"
          tabIndex={0}
          aria-activedescendant={selectedIndex >= 0 ? `move-target-option-${selectedIndex}` : undefined}
          onFocus={(event) => {
            // 취소에서 돌아오면 선택 인덱스가 그대로여도 Enter로 확정할 행을 보여 준다.
            if (event.target === event.currentTarget && event.relatedTarget === cancelRef.current && selectedIndex >= 0) {
              revealOption(selectedIndex);
            }
          }}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
              event.preventDefault();
              const next = event.key === "Home" ? rows.find((row) => !row.disabled)
                : event.key === "End" ? [...rows].reverse().find((row) => !row.disabled)
                  : event.key === "ArrowDown" ? rows.slice(selectedIndex + 1).find((row) => !row.disabled)
                    : rows.slice(0, selectedIndex < 0 ? rows.length : selectedIndex).reverse().find((row) => !row.disabled);
              if (next) {
                keyboardSelection.current = true;
                // 목록만 스크롤한 뒤 Home/End로 같은 행을 고르면 선택 변경 효과가 실행되지 않는다.
                if (next.tabId === selectedTabId) revealOption(selectedIndex);
                setSelectedTabId(next.tabId);
              }
            } else if (event.key === "Enter") {
              if (event.ctrlKey || event.metaKey || event.altKey) return;
              event.preventDefault();
              if (!event.repeat) pick(selectedIndex);
            } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
              const index = menuTypeAheadIndex(rows, selectedIndex, event.key);
              if (index === null) return;
              event.preventDefault();
              keyboardSelection.current = true;
              setSelectedTabId(rows[index].tabId);
            }
          }}
        >
          {rows.map((row, index) => (
            <TargetOption
              key={row.tabId ?? "new-tab"}
              row={row}
              hostLabels={hostLabels}
              index={index}
              selected={index === selectedIndex}
              hover={hover}
              pick={pick}
              t={t}
            />
          ))}
        </ul>
      ) : null}
      <div className="modal-actions">
        <button type="button" ref={cancelRef} aria-keyshortcuts="Escape"
          aria-describedby={empty ? "move-target-hint" : undefined} onClick={closeModal}>
          {t("moveTarget.cancel")}
        </button>
      </div>
    </div>
  );
}

const TargetOption = memo(function TargetOption({ row, hostLabels, index, selected, hover, pick, t }: {
  row: MoveTargetRow & { label: string; leafIds: string[] };
  hostLabels: ReadonlyMap<string, string>;
  index: number;
  selected: boolean;
  hover: (tabId: string | null) => void;
  pick: (index: number) => void;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const [locations, fullPaths] = useWorkbenchStore(useShallow(state => {
    const paths = new Map<string, string>();
    for (const id of row.leafIds) {
      const pane = state.panes[id];
      const cwd = safePath(pane?.cwd);
      if (!pane || !cwd) continue;
      const remote = pane.hostId && pane.hostId !== "local" ? pane.hostId : null;
      const prefix = remote ? (hostLabels.get(remote) ?? remote) + ":" : "";
      paths.set(prefix + cwd, prefix + abbreviateHome(cwd, remote ? pane.homeDir : state.homeDir));
    }
    return [[...paths.values()].join(" · "), [...paths.keys()].join("\n")];
  }));
  return (
    <li
      role="option"
      aria-selected={selected}
      aria-disabled={row.disabled ? true : undefined}
      id={`move-target-option-${index}`}
      className={`move-target-row${row.disabled ? " disabled" : ""}`}
      onMouseMove={() => {
        if (row.disabled || !pointerMoved()) return;
        hover(row.tabId);
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        className={selected ? "palette-selected" : undefined}
        disabled={row.disabled}
        onClick={() => pick(index)}
      >
        <span className="move-target-info">
          <span className="move-target-title">{row.label}</span>
          {locations && <span className="move-target-locations" title={fullPaths}>{locations}</span>}
        </span>
        {row.paneCount !== null ? (
          <span className="move-target-count">{t("moveTarget.paneCount", { n: row.paneCount })}</span>
        ) : null}
        {row.reason ? <span className="move-target-reason">{reasonText(row.reason, t)}</span> : null}
      </button>
    </li>
  );
});

function reasonText(reason: MoveTargetReason, t: (key: string, params?: Record<string, string | number>) => string): string {
  return reason.key === "moveTarget.full"
    ? t("moveTarget.full", { max: reason.max })
    : t("moveTarget.tooMany", { n: reason.n, max: reason.max });
}
