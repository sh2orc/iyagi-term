/**
 * 설정 페이지(04-ui.md §1: 모달 대신 별도 페이지, 왼쪽 그룹 → 오른쪽 내용,
 * 상단 "터미널로 이동", 그룹 전환은 입력 중인 폼을 유지한다).
 *
 * 구조는 features/settings/schema.ts가 정본이다 — 내비게이션, 설정 검색,
 * 각 행의 라벨이 모두 같은 정의를 읽으므로 그룹/항목이 어긋날 수 없다.
 * 저장 버튼은 없다: 모든 값은 바꾸는 즉시 적용되고 로컬에 저장된다.
 *
 * 패널은 처음 방문할 때 마운트하고, 이후에는 감추기만 한다. 그룹을 오갈 때
 * 관리 실행 폼에 입력한 값이 유지된다(04 §1).
 */

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Capabilities } from "../generated/Capabilities";
import type { DaemonClient } from "../features/daemon/client";
import type { Platform } from "../features/terminal/shortcuts";
import { ProfilesPanel } from "../features/profiles/ProfilesPanel";
import { CompatibilityMatrix } from "../features/profiles/CompatibilityMatrix";
import { ManagedRunDialog } from "../features/workloads/ManagedRunDialog";
import { getManagedRunDeps } from "../features/workloads/managedRunDeps";
import { GeneralPanel } from "../features/settings/GeneralPanel";
import { TerminalPanel } from "../features/settings/TerminalPanel";
import { TrackpadPanel } from "../features/settings/TrackpadPanel";
import { ResourcePanel } from "../features/settings/ResourcePanel";
import { ShortcutsPanel } from "../features/settings/ShortcutsPanel";
import { MissionSettings } from "../features/missions/MissionSettings";
import { HostsPanel } from "../features/hosts/HostsPanel";
import type { HostClientManager } from "../features/bridge/hostClients";
import {
  groupById,
  normalizeSettingsSearch,
  searchGroups,
  searchItems,
  type SettingsGroupId,
  type SettingsItemDef,
} from "../features/settings/schema";
import { retryPreferenceSave, usePreferenceSaveFailed, usePreferences } from "../store/preferences";
import { useShellProfileStore } from "../stores/shellProfileStore";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useCompositionKeys } from "./useCompositionKeys";
import { keepTabStops } from "./plainTabStops";
import { pointerMoved } from "./pointerMoved";
import { useI18n, useI18nStore, useLanguageSaveFailed } from "../i18n";
import { registerCatalog } from "../i18n/core";
import { settingsPageCatalog } from "../i18n/settingsPageCatalog";
import "./settings.css";

registerCatalog("settingsPage", settingsPageCatalog);

/**
 * "기본값으로 되돌리기": 문구가 약속한 언어·테마·터미널·자원 관리 값만 되돌린다 — 실행
 * 프로필·사용자 셸, 그리고 연동(CLI 자율 권한·게이트웨이 킬 스위치)·단축키·트랙패드는
 * 그대로 둔다(preferences.SETTINGS_RESET_KEYS).
 */
function resetDeclarativeSettings(): void {
  // 저장 실패 시 일부만 초기화된 설정이 남지 않도록 같은 저장 키의 값은 한 번에 쓴다.
  usePreferences.getState().resetSettingsDefaults();
  useI18nStore.getState().setLanguage(null);
  useShellProfileStore.getState().setDefault(null);
}

export function SettingsPage({ client, platform, hosts }: { client: DaemonClient; platform: Platform; hosts?: HostClientManager }): JSX.Element {
  const { t, language } = useI18n();
  const preferenceSaveFailed = usePreferenceSaveFailed();
  const languageSaveFailed = useLanguageSaveFailed();
  const [failedRetries, setFailedRetries] = useState(0);
  const [retrySaved, setRetrySaved] = useState(false);
  useEffect(() => {
    if (!preferenceSaveFailed && !languageSaveFailed) setFailedRetries(0);
    else setRetrySaved(false);
  }, [preferenceSaveFailed, languageSaveFailed]);
  useEffect(() => {
    if (!retrySaved) return;
    const timer = setTimeout(() => setRetrySaved(false), 3000);
    return () => clearTimeout(timer);
  }, [retrySaved]);
  const saveErrors = [preferenceSaveFailed, languageSaveFailed];
  const saveMessage = saveErrors.includes("SecurityError") ? "settings.saveBlocked"
    : saveErrors.includes("QuotaExceededError") ? "settings.saveQuota"
    : "settings.saveFailed";
  // 관리 실행 진입점(팔레트·빈 프로젝트)은 "run" 그룹을 요청한다 — 페이지가
  // 이미 떠 있어도 요청이 바뀌면 그 그룹으로 옮긴다.
  const requestedGroup = useWorkbenchStore((s) => s.settingsGroup);
  const requestId = useWorkbenchStore((s) => s.settingsRequestId);
  const [{ group, visited }, setGroup] = useReducer(
    (state: { group: SettingsGroupId; visited: SettingsGroupId[] }, next: SettingsGroupId) => {
      if (state.group === next) return state;
      return { group: next, visited: state.visited.includes(next) ? state.visited : [...state.visited, next] };
    },
    requestedGroup ?? "general",
    (first) => ({ group: first, visited: [first] }),
  );
  const [IntegrationPanel, setIntegrationPanel] = useState<typeof import("../features/settings/IntegrationPanel").IntegrationPanel>();
  const [integrationFailed, setIntegrationFailed] = useState(false);
  const needsIntegration = visited.includes("integrations");
  useEffect(() => {
    if (!needsIntegration || IntegrationPanel || integrationFailed) return;
    let active = true;
    void import("../features/settings/IntegrationPanel").then(
      module => { if (active) setIntegrationPanel(() => module.IntegrationPanel); },
      () => { if (active) setIntegrationFailed(true); },
    );
    return () => { active = false; };
  }, [needsIntegration, IntegrationPanel, integrationFailed]);
  const [query, setQuery] = useState("");
  const searchTerm = normalizeSettingsSearch(query);
  // 검색 결과 가운데 화살표로 고른 것(명령 팔레트와 같다 — 초점은 검색 칸에 두고 Enter로 연다).
  const [activeResult, setActiveResult] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const focusAfterSearchReset = useRef(false);
  const searchComposition = useCompositionKeys();
  const resultsRef = useRef<HTMLUListElement>(null);
  const [highlight, setHighlight] = useState<{ id: string; group: SettingsGroupId } | null>(null);
  const [resetStep, setResetStep] = useState<"initial" | "confirm" | "closed">("initial");
  // 초기화 영역을 누른 수단은 pointerdown에서 읽는다 — WebKit은 두드림의 클릭을 mouse로 알린다.
  const resetPointer = useRef("");
  const resetTapAt = useRef(-Infinity);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [capabilityAttempt, retryCapabilities] = useReducer((n: number) => n + 1, 0);
  const compatibilityHeading = useRef<HTMLHeadingElement>(null);
  const capabilityRetry = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const currentGroupRef = useRef<HTMLButtonElement>(null);
  const focusPanel = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // 머리말·탐색 메뉴는 tabIndex를 직접 적는다. 패널 본문의 단추·체크 상자도 WebKit 기본 Tab에 닿게 한다.
  useEffect(() => keepTabStops(contentRef.current), []);
  const probe = getManagedRunDeps()?.probe ?? null;
  const [profileCloseAttempt, setProfileCloseAttempt] = useState(0);
  const cancelProfileDelete = useRef<(() => void) | null>(null);
  const onProfileDirtyChange = useCallback((dirty: boolean) => {
    if (useWorkbenchStore.getState().profileDirty !== dirty) useWorkbenchStore.setState({ profileDirty: dirty });
    if (!dirty) setProfileCloseAttempt(0);
  }, []);
  const returnToTerminal = () => {
    if (useWorkbenchStore.getState().profileDirty) {
      setQuery("");
      selectGroup("profiles");
      setProfileCloseAttempt(n => n + 1);
      return;
    }
    useWorkbenchStore.getState().setPage("terminal");
  };
  /**
   * Esc는 터미널로 돌아가기 — 배치 편집 화면과 같은 규칙이다. 대화상자를 닫는 Esc(모달이 떠 있다)·
   * 조합 중인 Esc·누른 채 반복되는 Esc는 화면을 닫지 않는다(대화상자가 자기 몫으로 먼저 닫는다).
   * 입력 칸의 Esc는 칸에서 빠져나와 제목으로 초점만 옮긴다 — 고치던 값을 한 번에 잃지 않게.
   */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    // 그룹에서 본문으로 건너온 직후에만 역방향으로 같은 그룹에 돌아간다.
    if (event.key === "Tab" && event.shiftKey && !event.defaultPrevented && !event.ctrlKey && !event.metaKey &&
        event.target instanceof HTMLElement && event.target.matches(".settings-panel") && currentGroupRef.current) {
      event.preventDefault();
      currentGroupRef.current.focus();
      return;
    }
    if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
    // 한글 후보 창의 Esc는 입력기의 것이다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (useWorkbenchStore.getState().modal !== null) return;
    event.preventDefault();
    // 사용자 셸 삭제 확인이 열려 있으면 목록 밖에서 누른 Esc도 그 확인만 닫는다 — 초점과 고치던 값은 그대로 둔다.
    const shellCancel = event.currentTarget.querySelector<HTMLButtonElement>(
      '.settings-panel:not([hidden]) .custom-shell-list [aria-keyshortcuts="Escape"]');
    if (shellCancel) {
      shellCancel.click();
      return;
    }
    // 실행 프로필 삭제 확인도 같다 — 그 단추는 누르면 지우므로 패널이 내준 취소 함수를 부른다.
    if (group === "profiles" && cancelProfileDelete.current) {
      cancelProfileDelete.current();
      return;
    }
    const target = event.target;
    if (target instanceof HTMLElement && target.matches("input, textarea, select")) {
      target.blur();
      headingRef.current?.focus();
      return;
    }
    if (resetStep === "confirm") {
      // 확인 버튼이 사라질 때만 초기화 버튼으로 초점을 돌리고, 이미 옮긴 초점은 유지한다.
      const inActions = target instanceof HTMLElement && target.closest(".settings-reset-actions");
      setResetStep(inActions ? "closed" : "initial");
      return;
    }
    returnToTerminal();
  };

  const hasLoginAgent = platform === "darwin" && !!client.loginAgent;
  const hasDaemonRestart = !!client.restartDaemon;
  const { visibleGroups, matchedItems } = useMemo(() => {
    const available = (item: SettingsItemDef) =>
      (item.id !== "loginAgent" || hasLoginAgent) && (item.id !== "daemonRestart" || hasDaemonRestart) &&
      (item.id !== "optionAsMeta" || platform === "darwin");
    return { visibleGroups: searchGroups(searchTerm, t, available), matchedItems: searchItems(searchTerm, t, available) };
    // t는 렌더마다 만들어지지만 같은 언어에서는 같은 번역을 돌려준다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchTerm, language, hasLoginAgent, hasDaemonRestart, platform]);

  const selectGroup = (next: SettingsGroupId) => {
    setGroup(next);
    useWorkbenchStore.getState().openSettings(next);
  };
  const openResult = (item: SettingsItemDef) => {
    selectGroup(item.group);
    setHighlight({ id: item.id, group: item.group });
  };
  const active = Math.min(activeResult, matchedItems.length - 1);
  const soleGroup = searchTerm && !matchedItems.length && visibleGroups.length === 1 ? visibleGroups[0] : null;
  const searchStatus = !searchTerm ? null
    : matchedItems.length ? t("settings.searchCount", { count: matchedItems.length })
    : visibleGroups.length ? t("settings.searchGroupCount", { count: visibleGroups.length })
    : t("settings.searchNone");

  // 검색어가 바뀌면 Enter 대상은 첫 결과로 돌아가지만 그룹 목록과 이전 스크롤 위치가 이를 가릴 수 있다.
  useEffect(() => {
    if (searchTerm) {
      resultsRef.current?.firstElementChild?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      return;
    }
    // 입력 직후 브라우저의 스크롤 보정이 끝나면 고정 검색창 아래에 선택한 그룹을 복원한다.
    const search = searchRef.current;
    if (focusAfterSearchReset.current) {
      focusAfterSearchReset.current = false;
      if (document.activeElement === document.body) search?.focus();
    }
    if (!search || document.activeElement !== search) return;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === search && getComputedStyle(search).position === "sticky") {
        currentGroupRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [searchTerm]);

  const previousRequest = useRef({ group: requestedGroup, requestId });
  const leavingControl = useRef<Element | null>(null);
  useEffect(() => {
    if (previousRequest.current.group !== requestedGroup || previousRequest.current.requestId !== requestId) {
      previousRequest.current = { group: requestedGroup, requestId };
      if (requestedGroup !== null) {
        // 숨겨질 패널에 초점이 있으면 새 그룹이 aria-current를 받은 뒤 그 이름을 읽도록 한다.
        if (requestedGroup !== group && contentRef.current?.contains(document.activeElement)) {
          leavingControl.current = document.activeElement;
        }
        // 뒤로 가기나 메뉴가 요청한 그룹을 검색어가 가리면 필터를 푼다.
        if (!visibleGroups.some(entry => entry.id === requestedGroup)) {
          // 검색어와 활성 결과가 DOM에서 사라진 뒤 검색창으로 돌아간다.
          focusAfterSearchReset.current = !!resultsRef.current?.contains(document.activeElement);
          setQuery("");
        }
        setGroup(requestedGroup);
        return;
      }
    }
    // 검색 중 첫 결과를 미리 보여 줄 때는 이동 기록을 남기지 않는다.
    if (visibleGroups.length === 0) return;
    if (!visibleGroups.some((entry) => entry.id === group)) setGroup(visibleGroups[0].id);
  }, [visibleGroups, group, requestedGroup, requestId]);

  useEffect(() => {
    contentRef.current?.scrollTo(0, 0);
    const previous = leavingControl.current;
    leavingControl.current = null;
    if (focusPanel.current) {
      focusPanel.current = false;
      contentRef.current?.querySelector<HTMLElement>(".settings-panel:not([hidden])")?.focus({ preventScroll: true });
    } else if ((previous && (document.activeElement === previous || document.activeElement === document.body)) ||
        document.activeElement?.matches(".settings-nav > button:not([aria-current])")) {
      currentGroupRef.current?.focus();
    }
  }, [group]);

  // 선택한 결과가 마운트된 뒤 연결된 컨트롤에 초점을 준다. 읽기용 카드나
  // 비활성 설정은 제목에서부터 읽고 Tab으로 다음 조작에 갈 수 있게 한다.
  const waitingForIntegration = highlight?.group === "integrations" && !IntegrationPanel;
  useEffect(() => {
    if (highlight === null || waitingForIntegration) return;
    const row = contentRef.current?.querySelector<HTMLElement>(`.settings-panel:not([hidden]) [data-setting-id="${highlight.id}"]`);
    if (!row) return;
    const folded = row.closest<HTMLDetailsElement>("details.mission-settings-more");
    if (folded) folded.open = true;
    const label = row.querySelector<HTMLLabelElement>(".setting-label");
    const control = label?.control;
    const target = control && !control.matches(":disabled") ? control
      : label ?? row.querySelector<HTMLElement>("h2, h3, summary") ?? row;
    if (target !== control && !target.matches("summary")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "center" });
    row.classList.add("setting-row-highlight");
    const timer = setTimeout(() => setHighlight(null), 1600);
    return () => {
      clearTimeout(timer);
      row.classList.remove("setting-row-highlight");
    };
  }, [highlight, waitingForIntegration]);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // 관리 실행은 자체 스냅샷을 읽는다. 공유 정보는 프로필이나 호환성 화면에서 처음 필요하다.
  const needsCapabilities = visited.includes("profiles") || visited.includes("compatibility");
  useEffect(() => {
    if (!needsCapabilities) return;
    let active = true;
    setCapabilities(null);
    setLoadError(false);
    void client.systemSnapshot().then(
      snapshot => {
        if (!active) return;
        if (document.activeElement === capabilityRetry.current) (compatibilityHeading.current ?? currentGroupRef.current)?.focus();
        setCapabilities(snapshot.capabilities);
      },
      () => { if (active) setLoadError(true); },
    );
    return () => { active = false; };
  }, [client, needsCapabilities, capabilityAttempt]);

  const showCapabilityRetry = loadError || capabilityAttempt > 0;
  const capabilityNotice = !capabilities && <p>
    <span role="status">{t(loadError ? "settings.capabilitiesError" : "settings.capabilitiesLoading")}</span>{" "}
    {showCapabilityRetry && (
      <button type="button" ref={capabilityRetry} aria-disabled={!loadError}
        onClick={() => { if (loadError) retryCapabilities(); }}>
        {t("settings.capabilitiesRetry")}
      </button>
    )}
  </p>;

  const panel = (id: SettingsGroupId, body: JSX.Element): JSX.Element => (
    <section className="settings-panel" tabIndex={-1} hidden={group !== id} aria-label={t(groupById(id).titleKey)}>
      {visited.includes(id) ? body : null}
    </section>
  );

  return (
    <main className="settings-page" aria-labelledby="settings-title" onKeyDown={onKeyDown}>
      {/* WebKit 기본 Tab 이동에서도 헤더와 탐색 메뉴의 단추를 건너뛰지 않도록 tabIndex를 명시한다. */}
      <header className="settings-header">
        <div>
          <h1 id="settings-title" ref={headingRef} tabIndex={-1}>{t("settings.title")}</h1>
          <p>{t("settings.description")} {preferenceSaveFailed || languageSaveFailed ? (
            <span className="setting-error" role="alert">
              {failedRetries > 0 && t("settings.retrySaveFailed", { count: failedRetries }) + " "}
              <span id="settings-save-error">{t(saveMessage)}</span>{" "}
              <button type="button" tabIndex={0} aria-describedby="settings-save-error" onKeyDown={event => {
                if (event.key === "Enter" && event.repeat) event.preventDefault();
              }} onClick={event => {
                const focused = document.activeElement === event.currentTarget;
                if (preferenceSaveFailed) retryPreferenceSave();
                if (languageSaveFailed) useI18nStore.setState(state => state);
                if (usePreferenceSaveFailed.getState() || useLanguageSaveFailed.getState()) {
                  setFailedRetries(count => count + 1);
                } else {
                  setRetrySaved(true);
                  if (focused) headingRef.current?.focus();
                }
              }}>{t("settings.retrySave")}</button>
            </span>
          ) : !retrySaved && <span className="muted">{t(group === "missions" ? "missions.settings.saveHint" : "settings.applied")}</span>}
            <span role="status">{retrySaved && !preferenceSaveFailed && !languageSaveFailed && t("settings.retrySaved")}</span>
          </p>
        </div>
        <button type="button" tabIndex={0} className="settings-return" onClick={returnToTerminal}>{t("settings.return")}</button>
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t("settings.groups")}>
          <input
            ref={searchRef}
            {...searchComposition}
            type="search"
            className="settings-search"
            value={query}
            placeholder={t("settings.searchPlaceholder")}
            aria-label={t("settings.search")}
            onChange={(event) => {
              const value = event.target.value;
              setQuery(value);
              if (normalizeSettingsSearch(value) !== searchTerm) setActiveResult(0);
              // 미리보기를 끝내면 새 방문을 기록하지 않고 마지막 선택으로 돌아간다.
              if (!value.trim()) setGroup(requestedGroup ?? "general");
            }}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={matchedItems.length > 0}
            aria-controls={matchedItems.length > 0 ? "settings-results-list" : undefined}
            aria-activedescendant={matchedItems.length > 0 ? `settings-result-${active}` : undefined}
            aria-keyshortcuts={matchedItems.length > 0 || soleGroup ? "Enter" : undefined}
            onKeyDown={(event) => {
              // 한글 후보 창의 키는 입력기가 처리한다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
              if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (matchedItems.length === 0) {
                // 항목 없이 그룹만 일치할 때도 Enter로 미리보기를 실제 선택으로 바꾼다.
                if (soleGroup && event.key === "Enter" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                  event.preventDefault();
                  selectGroup(soleGroup.id);
                  currentGroupRef.current?.focus();
                }
                return;
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                const next = Math.max(0, Math.min(matchedItems.length - 1, active + (event.key === "ArrowDown" ? 1 : -1)));
                setActiveResult(next);
                resultsRef.current?.children[next]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
              } else if (event.key === "Enter") {
                openResult(matchedItems[active]);
              } else {
                return;
              }
              event.preventDefault();
            }}
          />
          <div role="status" aria-atomic="true">
            {searchStatus && <p className="muted settings-search-none">{searchStatus}</p>}
          </div>
          {visibleGroups.map(entry => (
            <button
              key={entry.id}
              ref={group === entry.id ? currentGroupRef : undefined}
              type="button"
              tabIndex={0}
              aria-current={group === entry.id ? "page" : undefined}
              onClick={event => {
                // 검색 중에는 Tab으로 사이드바의 결과 목록에 이어서 진입한다.
                focusPanel.current = event.detail === 0 && !searchTerm && group !== entry.id;
                selectGroup(entry.id);
              }}
            >
              <span>{t(entry.titleKey)}</span>
              <small>{t(entry.hintKey)}</small>
            </button>
          ))}
          {matchedItems.length > 0 ? (
            <div className="settings-results">
              <h2 id="settings-results-title">{t("settings.searchResults")}</h2>
              <ul ref={resultsRef} id="settings-results-list" role="listbox" aria-labelledby="settings-results-title">
                {matchedItems.map((entry, index) => (
                  <li key={entry.id} id={`settings-result-${index}`} role="option" aria-selected={index === active}>
                    <button
                      type="button"
                      tabIndex={0}
                      onFocus={() => setActiveResult(index)}
                      onKeyDown={event => {
                        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                        if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
                            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                        event.preventDefault();
                        const next = index + (event.key === "ArrowDown" ? 1 : -1);
                        resultsRef.current?.children[next]?.querySelector("button")?.focus();
                      }}
                      onMouseMove={() => {
                        // 결과 단추에 초점이 있으면 Enter로 열릴 항목을 선택 상태로 유지한다.
                        if (pointerMoved() && !resultsRef.current?.contains(document.activeElement)) setActiveResult(index);
                      }}
                      onClick={() => openResult(entry)}
                    >
                      <span>{t(entry.labelKey)}</span>
                      <small>{t(groupById(entry.group).titleKey)}</small>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="settings-nav-footer" onKeyDown={event => {
            // 초기화와 취소 사이에서 초점이 바뀔 때 누르고 있던 Enter가 다음 버튼까지 누르지 않게 한다.
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}
            onPointerDownCapture={event => { resetPointer.current = event.pointerType; }}
            onClickCapture={event => {
              // 더블클릭의 둘째 클릭도 같다 — 첫 클릭으로 그 자리에 온 단추(되돌리기·취소·초기화)를 누르지 않게 한다.
              // shortcut: 터치는 둘째 두드림이 누름 횟수 1로 오기도 해(WebKit) 0.5초 안의 새 두드림도 받지 않는다, 횟수 2로 알리면 뺀다.
              const tap = event.detail > 0 && resetPointer.current === "touch";
              if (event.detail > 1 || (tap && event.timeStamp - resetTapAt.current < 500)) event.stopPropagation();
              else resetTapAt.current = tap ? event.timeStamp : -Infinity;
            }}>
            {resetStep === "confirm" ? (
              <>
                <p className="muted" id="settings-reset-description">{t("settings.resetAllConfirm")}</p>
                <div className="settings-reset-actions">
                  <button type="button" tabIndex={0} autoFocus aria-describedby="settings-reset-description"
                    onClick={() => setResetStep("closed")}>{t("settings.cancel")}</button>
                  <button
                    type="button"
                    tabIndex={0}
                    aria-describedby="settings-reset-description"
                    onClick={() => { resetDeclarativeSettings(); setResetStep("closed"); }}
                  >
                    {t("settings.resetAllConfirmButton")}
                  </button>
                </div>
              </>
            ) : (
              <button type="button" tabIndex={0} className="settings-reset-all" autoFocus={resetStep === "closed"} onClick={() => setResetStep("confirm")}>
                {t("settings.resetAll")}
              </button>
            )}
          </div>
        </nav>
        <div className="settings-content" ref={contentRef} onFocus={event => {
          const field = event.target;
          if (field.matches(".settings-panel") || !field.matches(":focus-visible")) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          const rect = field.getBoundingClientRect();
          // WebKit은 Tab으로 이동할 때 일부 컨트롤을 스크롤 영역 밖에 남겨 둔다.
          if (rect.top < bounds.top + 6 || rect.bottom > bounds.bottom - 6) {
            field.scrollIntoView?.({ block: "center", inline: "nearest" });
          }
        }}>
          {panel("general", <GeneralPanel client={client} platform={platform} />)}
          {panel("terminal", <TerminalPanel platform={platform} />)}
          {panel("resources", <ResourcePanel />)}
          {panel("trackpad", <TrackpadPanel />)}
          {panel("run", (
            <ManagedRunDialog client={client} hosts={hosts} probe={probe} platform={platform} capabilities={capabilities}
              onClose={returnToTerminal} onOpenProfiles={() => selectGroup("profiles")} onOpenCompatibility={() => selectGroup("compatibility")} />
          ))}
          {panel("profiles", (
            <>
              {group === "profiles" && showCapabilityRetry && capabilityNotice}
              <ProfilesPanel probe={probe} platform={platform === "windows" ? "windows" : "other"} capabilities={capabilities} showCompatibility={false}
                onDirtyChange={onProfileDirtyChange} closeAttempt={profileCloseAttempt} cancelDeleteRef={cancelProfileDelete} />
            </>
          ))}
          {panel("shortcuts", <ShortcutsPanel platform={platform} />)}
          {panel("integrations", IntegrationPanel ? <IntegrationPanel active={group === "integrations"} /> : integrationFailed ? (
            <div role="alert">
              {t("app.pageLoadFailed")}
              <button type="button" onClick={() => setIntegrationFailed(false)}>{t("app.startup.retry")}</button>
            </div>
          ) : <p role="status">{t("agentSessions.loading")}</p>)}
          {panel("hosts", hosts ? <HostsPanel manager={hosts} client={client} /> : <></>)}
          {panel("missions", <MissionSettings client={client} />)}
          {panel("compatibility", (
            <>
              <h2 ref={group === "compatibility" ? compatibilityHeading : undefined} tabIndex={-1}>{t("settings.compatibility")}</h2>
              {capabilities ? <p className="muted">{t("settings.compatibilityHint")}</p> : group === "compatibility" && capabilityNotice}
              <CompatibilityMatrix capabilities={capabilities} />
            </>
          ))}
        </div>
      </div>
    </main>
  );
}
