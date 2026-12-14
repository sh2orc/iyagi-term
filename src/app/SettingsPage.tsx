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

import { useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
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
import { IntegrationPanel } from "../features/settings/IntegrationPanel";
import { HostsPanel } from "../features/hosts/HostsPanel";
import type { HostClientManager } from "../features/bridge/hostClients";
import {
  groupById,
  searchGroups,
  searchItems,
  type SettingsGroupId,
  type SettingsItemDef,
} from "../features/settings/schema";
import { SETTINGS_RESET_KEYS, usePreferences } from "../store/preferences";
import { useShellProfileStore } from "../stores/shellProfileStore";
import { useWorkbenchStore } from "../store/workbenchStore";
import { useI18n, useI18nStore } from "../i18n";
import "./settings.css";

/**
 * "기본값으로 되돌리기": 문구가 약속한 언어·테마·터미널·자원 관리 값만 되돌린다 — 실행
 * 프로필·사용자 셸, 그리고 연동(CLI 자율 권한·게이트웨이 킬 스위치)·단축키·트랙패드는
 * 그대로 둔다(preferences.SETTINGS_RESET_KEYS).
 */
function resetDeclarativeSettings(): void {
  const { resetPreference } = usePreferences.getState();
  for (const key of SETTINGS_RESET_KEYS) resetPreference(key);
  useI18nStore.getState().setLanguage(null);
  useShellProfileStore.getState().setDefault(null);
}

export function SettingsPage({ client, platform, hosts }: { client: DaemonClient; platform: Platform; hosts?: HostClientManager }): JSX.Element {
  const { t, language } = useI18n();
  // 관리 실행 진입점(팔레트·빈 프로젝트)은 "run" 그룹을 요청한다 — 페이지가
  // 이미 떠 있어도 요청이 바뀌면 그 그룹으로 옮긴다.
  const requestedGroup = useWorkbenchStore((s) => s.settingsGroup);
  const [{ group, visited }, setGroup] = useReducer(
    (state: { group: SettingsGroupId; visited: SettingsGroupId[] }, next: SettingsGroupId) => {
      if (state.group === next) return state;
      return { group: next, visited: state.visited.includes(next) ? state.visited : [...state.visited, next] };
    },
    requestedGroup ?? "general",
    (first) => ({ group: first, visited: [first] }),
  );
  const [query, setQuery] = useState("");
  // 검색 결과 가운데 화살표로 고른 것(명령 팔레트와 같다 — 초점은 검색 칸에 두고 Enter로 연다).
  const [activeResult, setActiveResult] = useState(0);
  const resultsRef = useRef<HTMLUListElement>(null);
  const [highlight, setHighlight] = useState<{ id: string } | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [loadError, setLoadError] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const probe = getManagedRunDeps()?.probe ?? null;
  const returnToTerminal = () => useWorkbenchStore.getState().setPage("terminal");
  /**
   * Esc는 터미널로 돌아가기 — 배치 편집 화면과 같은 규칙이다. 대화상자를 닫는 Esc(모달이 떠 있다)·
   * 조합 중인 Esc·누른 채 반복되는 Esc는 화면을 닫지 않는다(대화상자가 자기 몫으로 먼저 닫는다).
   * 입력 칸의 Esc는 칸에서 빠져나와 제목으로 초점만 옮긴다 — 고치던 값을 한 번에 잃지 않게.
   */
  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
    // 한글 후보 창의 Esc는 입력기의 것이다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (useWorkbenchStore.getState().modal !== null) return;
    event.preventDefault();
    const target = event.target;
    if (target instanceof HTMLElement && target.matches("input, textarea, select")) {
      target.blur();
      headingRef.current?.focus();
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
    return { visibleGroups: searchGroups(query, t, available), matchedItems: searchItems(query, t, available) };
    // t는 렌더마다 만들어지지만 같은 언어에서는 같은 번역을 돌려준다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, language, hasLoginAgent, hasDaemonRestart, platform]);

  const openResult = (item: SettingsItemDef) => {
    setGroup(item.group);
    setHighlight({ id: item.id });
  };
  const active = Math.min(activeResult, matchedItems.length - 1);

  // 검색으로 현재 그룹이 목록에서 빠지면 첫 결과로 옮겨 준다(빈 화면 방지).
  useEffect(() => {
    if (visibleGroups.length === 0) return;
    if (!visibleGroups.some((entry) => entry.id === group)) setGroup(visibleGroups[0].id);
  }, [visibleGroups, group]);

  useEffect(() => { if (requestedGroup !== null) setGroup(requestedGroup); }, [requestedGroup]);

  useEffect(() => { contentRef.current?.scrollTo(0, 0); }, [group]);

  // 선택한 결과가 마운트된 뒤 연결된 컨트롤에 초점을 준다. 읽기용 카드나
  // 비활성 설정은 제목에서부터 읽고 Tab으로 다음 조작에 갈 수 있게 한다.
  useEffect(() => {
    if (highlight === null) return;
    const row = contentRef.current?.querySelector<HTMLElement>(`.settings-panel:not([hidden]) [data-setting-id="${highlight.id}"]`);
    if (!row) return;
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
  }, [highlight]);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // 관리 실행은 자체 스냅샷을 읽는다. 공유 정보는 프로필이나 호환성 화면에서 처음 필요하다.
  const needsCapabilities = visited.includes("profiles") || visited.includes("compatibility");
  useEffect(() => {
    if (!needsCapabilities) return;
    let active = true;
    void client.systemSnapshot().then(
      snapshot => { if (active) setCapabilities(snapshot.capabilities); },
      () => { if (active) setLoadError(true); },
    );
    return () => { active = false; };
  }, [client, needsCapabilities]);

  const panel = (id: SettingsGroupId, body: JSX.Element): JSX.Element => (
    <section className="settings-panel" hidden={group !== id} aria-label={t(groupById(id).titleKey)}>
      {visited.includes(id) ? body : null}
    </section>
  );

  return (
    <main className="settings-page" aria-labelledby="settings-title" onKeyDown={onKeyDown}>
      <header className="settings-header">
        <div>
          <h1 id="settings-title" ref={headingRef} tabIndex={-1}>{t("settings.title")}</h1>
          <p>{t("settings.description")} <span className="muted">{t(group === "missions" ? "missions.settings.saveHint" : "settings.applied")}</span></p>
        </div>
        <button type="button" className="settings-return" onClick={returnToTerminal}>{t("settings.return")}</button>
      </header>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t("settings.groups")}>
          <input
            type="search"
            className="settings-search"
            value={query}
            placeholder={t("settings.searchPlaceholder")}
            aria-label={t("settings.search")}
            onChange={(event) => { setQuery(event.target.value); setActiveResult(0); }}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={matchedItems.length > 0}
            aria-controls={matchedItems.length > 0 ? "settings-results-list" : undefined}
            aria-activedescendant={matchedItems.length > 0 ? `settings-result-${active}` : undefined}
            aria-keyshortcuts={matchedItems.length > 0 ? "Enter" : undefined}
            onKeyDown={(event) => {
              // 한글 후보 창의 키는 입력기가 처리한다. WebKit은 조합 확정 때 keyCode 229만 보내기도 한다.
              if (matchedItems.length === 0 || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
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
          {visibleGroups.map(entry => (
            <button
              key={entry.id}
              type="button"
              aria-current={group === entry.id ? "page" : undefined}
              onClick={() => setGroup(entry.id)}
            >
              <span>{t(entry.titleKey)}</span>
              <small>{t(entry.hintKey)}</small>
            </button>
          ))}
          {visibleGroups.length === 0 ? <p className="muted settings-search-none" role="status">{t("settings.searchNone")}</p> : null}
          {matchedItems.length > 0 ? (
            <div className="settings-results">
              <h2 id="settings-results-title">{t("settings.searchResults")}</h2>
              <ul ref={resultsRef} id="settings-results-list" role="listbox" aria-labelledby="settings-results-title">
                {matchedItems.map((entry, index) => (
                  <li key={entry.id} id={`settings-result-${index}`} role="option" aria-selected={index === active}>
                    <button
                      type="button"
                      onMouseMove={() => setActiveResult(index)}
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
          <div className="settings-nav-footer">
            {confirmReset ? (
              <>
                <p className="muted">{t("settings.resetAllConfirm")}</p>
                <div className="settings-reset-actions">
                  <button type="button" onClick={() => setConfirmReset(false)}>{t("settings.cancel")}</button>
                  <button
                    type="button"
                    onClick={() => { resetDeclarativeSettings(); setConfirmReset(false); }}
                  >
                    {t("settings.resetAllConfirmButton")}
                  </button>
                </div>
              </>
            ) : (
              <button type="button" className="settings-reset-all" onClick={() => setConfirmReset(true)}>
                {t("settings.resetAll")}
              </button>
            )}
          </div>
        </nav>
        <div className="settings-content" ref={contentRef}>
          {panel("general", <GeneralPanel client={client} platform={platform} />)}
          {panel("terminal", <TerminalPanel platform={platform} />)}
          {panel("resources", <ResourcePanel />)}
          {panel("trackpad", <TrackpadPanel />)}
          {panel("run", (
            <ManagedRunDialog client={client} hosts={hosts} probe={probe} platform={platform} capabilities={capabilities}
              onClose={returnToTerminal} onOpenProfiles={() => setGroup("profiles")} onOpenCompatibility={() => setGroup("compatibility")} />
          ))}
          {panel("profiles", (
            <ProfilesPanel probe={probe} platform={platform === "windows" ? "windows" : "other"} capabilities={capabilities} showCompatibility={false} />
          ))}
          {panel("shortcuts", <ShortcutsPanel platform={platform} />)}
          {panel("integrations", <IntegrationPanel />)}
          {panel("hosts", hosts ? <HostsPanel manager={hosts} client={client} /> : <></>)}
          {panel("missions", <MissionSettings client={client} />)}
          {panel("compatibility", (
            <>
              <h2>{t("settings.compatibility")}</h2>
              <p className="muted">{t("settings.compatibilityHint")}</p>
              {loadError ? <p role="status">{t("settings.capabilitiesError")}</p> : null}
              <CompatibilityMatrix capabilities={capabilities} />
            </>
          ))}
        </div>
      </div>
    </main>
  );
}
