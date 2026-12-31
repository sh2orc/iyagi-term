import { memo, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createStore, useStore } from "zustand";
import { canWrite, ChatStatus, fleetRecipientKey, FleetTalk, PreviousChats, type DirectRecipient, type FleetTalkChannel, type FleetTalkSession } from "./FleetTalk";
import { ControllerContext } from "../../app/controllerContext";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import { confirmPageNavigation } from "../../app/pageRoutes";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type WorkbenchState } from "../../store/workbenchStore";
import { spinnerFrame } from "../automation/quietPanes";
import { panePhaseText } from "../monitor/statusStrings";
import { activitySessionKey, useTerminalActivity } from "../terminal/activity";
import { agentActivityFromStatus, paneAgentLabel, resolveAgentActivity, type AgentActivity } from "../terminal/agentNames";
import { placedTerminals } from "../terminal/layoutRoster";
import { findLeaf } from "../terminal/splitTree";
import { FleetCliLaunch } from "./FleetCliLaunch";
import { fleetShell } from "./fleetShell";
import { TerminalLinks } from "./TerminalLinks";
import { fleetSearchFilter, foldMissionSearch } from "./viewUtils";
import "./fleetAgents.css";

// Keep the squad still when only CPU and memory samples change, or a working CLI's title spinner advances:
// one frame per agent per second redrew the whole list and dropped frames in WebKit.
function rosterSelector() {
  let previous: Pick<WorkbenchState, "tabs" | "panes"> | undefined;
  return ({ tabs, panes }: WorkbenchState) => {
    if (previous && previous.tabs === tabs) {
      const before = previous.panes;
      if (before === panes || (Object.keys(before).length === Object.keys(panes).length &&
        Object.values(panes).every(pane => {
          const old = before[pane.leafId];
          return old === pane || (old && old.viewId === pane.viewId && old.sessionId === pane.sessionId &&
            old.phase === pane.phase && old.hostId === pane.hostId && old.readOnly === pane.readOnly &&
            old.ownerViewId === pane.ownerViewId &&
            (old.terminalTitle === pane.terminalTitle || spinnerFrame(old.terminalTitle, pane.terminalTitle)) &&
            old.reconnecting === pane.reconnecting && (old.title === pane.title || spinnerFrame(old.title, pane.title)) &&
            old.cwd === pane.cwd &&
            old.agent === pane.agent && old.mcodeStatus === pane.mcodeStatus && old.mcodeActivity === pane.mcodeActivity);
        }))) return previous;
    }
    previous = { tabs, panes };
    return previous;
  };
}

const filters = ["all", "waiting", "working", "unread"] as const;
export type AgentFilter = typeof filters[number];
// Keep these filters across view switches without re-rendering the mission list on every keystroke.
export function createAgentFilters(initial?: { filter: AgentFilter; query: string }) {
  return createStore<{ filter: AgentFilter; query: string }>(() => initial ?? { filter: "all", query: "" });
}
const Symbols = memo(DeskSymbols);

type AgentCardProps = {
  prefix: string; leafId: string; tabId: string; recipient: string; slot: string;
  name: string | null; title: string; location: string; cwd: string | null; label: string;
  activity: AgentActivity; estimated: boolean; unread: boolean; readOnly: boolean;
  channel?: FleetTalkChannel;
  jump: (tabId: string, leafId: string, recipient: string) => void;
  startChat?: (leafId: string, recipient: string, label: string) => void;
};

// Keep the SVG and buttons intact when only another terminal's activity changes.
const AgentCard = memo(function AgentCard({ prefix, leafId, tabId, recipient, slot, name, title, location,
  cwd, label, activity, estimated, unread, readOnly, channel, jump, startChat }: AgentCardProps) {
  const { t } = useI18n();
  const action = t(readOnly ? "missions.agents.observe" : activity === "waiting"
    ? "missions.agents.respond" : "missions.agents.open");
  const state = t(`missions.agents.${activity}`);
  return <div className="fleet-agent-card">
    <button type="button" data-agent={leafId} data-activity={activity}
      style={fleetShell("pane-" + leafId)} onClick={() => jump(tabId, leafId, recipient)}
      title={[name, title, location, cwd, state, estimated && t("missions.agents.estimated"), action].filter(Boolean).join(" · ")}>
      <span className="fleet-agent-stage">
        <span className="fleet-agent-slot">#{slot}</span>
        <DeskFigure prefix={prefix} output={activity === "working"} />
        <b>{activity === "waiting" ? "! " : "● "}{state}{estimated && <span aria-label={t("missions.agents.estimated")}> *</span>}</b>
        {unread && <small>{t("missions.agents.unread")}</small>}
      </span>
      <span className="fleet-agent-info">
        <b dir="auto">{name}</b>
        <strong dir="auto">{title}</strong>
        <span dir="auto">{location}</span>
      </span>
      <span className="fleet-agent-action">{action} ↗</span>
    </button>
    {startChat && !readOnly && <button type="button" data-talk-agent={leafId}
      aria-label={t("missions.talk.directTo", { name: [`#${slot}`, name, title].join(" · ") })}
      onClick={() => startChat(leafId, recipient, label)}>{t("missions.talk.direct")}{channel && <ChatStatus channel={channel} />}</button>}
  </div>;
});

// Subscribe per option so output from other terminals never redraws the active editor.
function UnreadOption({ session }: { session?: string | null }) {
  const { t } = useI18n();
  const unread = useTerminalActivity(state => !!session && state.unread.has(session));
  return unread ? <> · {t("missions.agents.unread")}</> : null;
}

type Shortcut = {
  recipient: string; channel: FleetTalkChannel; id: string; name: string;
  showDraft: boolean; open: (resume: boolean) => void;
};

// A partial broadcast can need review while another write is still pending.
function DeliveryShortcut({ channel, id, name, open, onSettled }: Shortcut & { onSettled: (id: string) => void }) {
  const { t } = useI18n();
  const receipts = useStore(channel, state => state.receipts);
  let check = 0, pending = 0;
  for (const row of receipts) {
    if (row.state === "check") check++;
    if (row.state === "pending") pending++;
  }
  const visible = !!(check || pending);
  useLayoutEffect(() => {
    // Completion updates only this channel, so the parent focus effect may not run.
    if (!visible) onSettled(id);
  }, [visible, id, onSettled]);
  if (!visible) return null;
  return <button type="button" data-review-chat={check ? id : undefined}
    data-pending-chat={pending ? id : undefined} onClick={() => open(false)}>
    <strong>
      {!!check && t("missions.talk.reviewDelivery", { count: check })}
      {!!check && !!pending && " · "}
      {!!pending && t("missions.talk.pendingCount", { count: pending })}
    </strong>
    <bdi>{name}</bdi>
  </button>;
}

function DraftShortcut({ channel, id, name, open }: Shortcut) {
  const { t } = useI18n();
  const available = useStore(channel, state => !!state.text.trim() &&
    !state.receipts.some(row => row.state === "pending" || row.state === "check"));
  if (!available) return null;
  return <button type="button" data-draft-chat={id} onClick={() => open(true)}>
    <strong>{t("missions.talk.resumeDraft")}</strong>
    <bdi>{name}</bdi>
  </button>;
}

function moveBetweenAgents(event: KeyboardEvent<HTMLDivElement>) {
  const { key, target } = event;
  if (key === "Enter" && event.repeat) event.preventDefault();
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
    event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
    !["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"].includes(key)) return;
  if (!(target instanceof HTMLButtonElement) || !target.parentElement) return;
  const selector = target.hasAttribute("data-talk-agent") ? "[data-talk-agent]" : "[data-agent]";
  if (!target.matches(selector)) return;
  event.preventDefault();
  if (key === "Home" || key === "End") {
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>(selector);
    buttons[key === "Home" ? 0 : buttons.length - 1]?.focus();
    return;
  }

  // Read-only cards leave gaps in the chat buttons. Use the current layout
  // and the nearest column in the first row that offers the same action.
  const origin = target.parentElement;
  const step = key === "ArrowDown" || key === "ArrowRight" ? "nextElementSibling" : "previousElementSibling";
  const vertical = key === "ArrowUp" || key === "ArrowDown";
  const top = vertical ? origin.offsetTop : 0;
  const left = vertical ? origin.offsetLeft : 0;
  let row: number | undefined;
  let closest: HTMLButtonElement | null = null;
  let distance = Infinity;
  for (let card = origin[step]; card instanceof HTMLElement; card = card[step]) {
    const button = card.querySelector<HTMLButtonElement>(selector);
    if (!button) continue;
    if (!vertical) return button.focus();
    const y = card.offsetTop;
    if (y === top) continue;
    if (row !== undefined && y !== row) break;
    row = y;
    const dx = Math.abs(card.offsetLeft - left);
    if (dx < distance) {
      closest = button;
      distance = dx;
      if (!dx) break;
    }
  }
  closest?.focus();
}

export const FleetAgents = memo(function FleetAgents({ criteria, talkSession }: {
  criteria: ReturnType<typeof createAgentFilters>; talkSession: FleetTalkSession;
}) {
  const { t, language } = useI18n();
  const controller = useContext(ControllerContext);
  const { filter, query } = useStore(criteria);
  const search = useRef<HTMLInputElement>(null);
  const needle = foldMissionSearch(query.trim());
  const [talk, setTalk] = useState<{ channel: FleetTalkChannel; direct?: DirectRecipient } | null>(null);
  const returnTo = useRef<{ key: string; resume: boolean } | null>(null);
  const groupButton = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);
  const source = useWorkbenchStore(useMemo(rosterSelector, []));
  const placed = useMemo(() => placedTerminals(source), [source, language]);
  const prefix = useId() + "-agent-";
  const focused = useRef<{ element: HTMLElement; card?: HTMLElement | null; recipient?: string } | null>(null);
  const selectedFilter = useRef<HTMLButtonElement>(null);
  const switcher = useRef<HTMLSelectElement>(null);
  const buttonRecipient = useCallback((button: HTMLElement) => {
    const id = button.dataset.talkAgent ?? button.dataset.reviewChat ?? button.dataset.pendingChat ?? button.dataset.draftChat;
    if (id === "*") return id;
    const pane = id && source.panes[id];
    return pane ? fleetRecipientKey(pane) : undefined;
  }, [source.panes]);
  const findButton = useCallback((key: string, selector: string) => {
    const buttons = section.current?.querySelectorAll<HTMLButtonElement>(selector);
    return buttons && Array.from(buttons).find(button => buttonRecipient(button) === key);
  }, [buttonRecipient]);
  const restoreLostFocus = useCallback((settled?: string) => {
    const previous = focused.current;
    if (!previous || previous.element.isConnected || (settled && previous.recipient !== settled)) return;
    focused.current = null;
    if (document.activeElement !== document.body) return;
    const { card, recipient } = previous;
    // Follow the original conversation across access and filter changes, never a reused pane.
    const conversation = recipient && !talk ? findButton(recipient,
      "[data-review-chat], [data-pending-chat], [data-draft-chat], [data-talk-agent]") : null;
    const sameAgent = card?.isConnected ? card.querySelector<HTMLButtonElement>("[data-agent]") : null;
    (conversation ?? sameAgent ?? (needle ? search.current : null) ?? selectedFilter.current ?? switcher.current)?.focus();
  }, [findButton, needle, talk]);
  const onDeliverySettled = useCallback((id: string) => {
    const button = focused.current?.element;
    if (!button || button.isConnected || button.dataset.pendingChat !== id) return;
    focused.current = null;
    if (document.activeElement === document.body) {
      (section.current?.querySelector<HTMLButtonElement>(".fleet-delivery-shortcuts button") ??
        switcher.current ?? selectedFilter.current ?? groupButton.current)?.focus();
    }
  }, []);
  useLayoutEffect(() => {
    if (!talk || !returnTo.current?.resume || talk.channel.getState().receipts.some(row => row.state === "check")) return;
    const editor = section.current?.querySelector<HTMLTextAreaElement>(".fleet-talk-send textarea");
    if (!editor || editor.readOnly) return;
    editor.focus();
  }, [talk]);
  useLayoutEffect(() => {
    if (!talk && returnTo.current) {
      const { key, resume } = returnTo.current;
      returnTo.current = null;
      const draftButton = resume ? (key === "*" ? groupButton.current : findButton(key, "[data-draft-chat]")) : null;
      (findButton(key, "[data-talk-agent]") ?? findButton(key, "[data-review-chat], [data-pending-chat]") ??
        draftButton ?? selectedFilter.current)?.focus();
    }
    restoreLostFocus();
  });

  const jump = useCallback((tabId: string, leafId: string, recipient: string) => {
    if (!confirmPageNavigation()) return;
    const store = useWorkbenchStore.getState();
    const tab = store.tabs.find(item => item.id === tabId);
    const target = store.panes[leafId];
    // A removed split must never redirect the user to its neighbour.
    if (tab?.kind !== "terminal" || !findLeaf(tab.root, leafId) || !target ||
      fleetRecipientKey(target) !== recipient) return;
    if (store.missionCreate) store.closeMissionCreate();
    store.setActiveTab(tabId, leafId);
    store.setPage("terminal");
    if (store.activeTabId === tabId && store.focusedLeafId === leafId) controller?.focusPaneTerminal(leafId);
  }, [controller]);

  const searching = !talk && !!needle;
  const roster = useMemo(() => placed.map((item, i) => {
    const pane = source.panes[item.leafId];
    const session = pane.sessionId && activitySessionKey(pane.hostId, pane.sessionId);
    const agent = pane.phase === "live" && !pane.reconnecting ? pane.agent : null;
    const estimated = !!agent && !agentActivityFromStatus(agent.session_status) && !pane.mcodeActivity;
    const title = agent?.session_name?.trim() || pane.terminalTitle?.trim() || item.title || item.tabTitle;
    const location = [pane.hostId && pane.hostId !== "local" && pane.hostId, item.tabTitle,
      item.cwd?.split(/[\\/]/).filter(Boolean).pop()].filter(Boolean).join(" · ");
    const slot = String(i + 1).padStart(2, "0");
    const name = paneAgentLabel(pane);
    const searchText = searching && agent
      ? foldMissionSearch([slot, name, title, item.tabTitle, pane.hostId || "local", item.cwd].join(" ")) : "";
    const label = [`#${slot}`, name, title, location].filter(Boolean).join(" · ");
    return { item, slot, agent, session, estimated, title, location, name, searchText, label,
      recipient: fleetRecipientKey(pane), readOnly: !canWrite(pane), reported: pane.mcodeActivity };
  }), [placed, source.panes, searching]);
  // Only inferred activity depends on output. The chat switcher and finder
  // subscribe to unread changes independently of the conversation.
  const selectActivity = useMemo(() => {
    const outputKeys: string[] = [];
    const badgeKeys: string[] = [];
    for (const row of roster) {
      if (!row.agent || !row.session || (talk?.direct && talk.direct.key !== row.recipient)) continue;
      if (row.estimated) outputKeys.push(row.session);
      if (!talk) badgeKeys.push(row.session);
    }
    type Activity = ReturnType<typeof useTerminalActivity.getState>;
    let previous: Activity | undefined;
    return (next: Activity) => {
      const old = previous;
      if (!old ||
        (old.sessions !== next.sessions && outputKeys.some(key => old.sessions.has(key) !== next.sessions.has(key))) ||
        (old.unread !== next.unread && badgeKeys.some(key => old.unread.has(key) !== next.unread.has(key)))) {
        previous = next;
        return next;
      }
      return old;
    };
  }, [roster, talk]);
  const { sessions, unread } = useTerminalActivity(selectActivity);
  const rows = useMemo(() => roster.map(row => ({
    ...row, unread: !!row.session && unread.has(row.session),
    activity: row.agent ? resolveAgentActivity(row.agent, !!row.session && sessions.has(row.session), row.reported) : null,
  })), [roster, sessions, unread]);
  const agents = rows.filter((row): row is typeof row & { activity: AgentActivity } => row.activity !== null);
  const direct = talk?.direct;
  const participants = direct ? agents.filter(row => row.recipient === direct.key) : agents;
  const startChat = useCallback((leafId: string, key: string, label: string, resume = false) => {
    const pane = useWorkbenchStore.getState().panes[leafId];
    if (!controller || !pane || !canWrite(pane) || fleetRecipientKey(pane) !== key) return;
    returnTo.current = { key, resume };
    setTalk({ channel: talkSession.forAgent(key, label), direct: { key, guard: controller.draftInputGuard(pane.viewId) } });
  }, [controller, talkSession]);
  const others = rows.filter(row => !row.activity);
  const matches = (row: typeof rows[number], by: AgentFilter) =>
    by === "all" || (by === "unread" ? row.unread : row.activity === by);
  const results = !searching ? agents : agents.filter(fleetSearchFilter(needle));
  const visible = results.filter(row => matches(row, filter));
  const hiddenMatches = searching && !visible.length && results.length > 0;
  const filterLabel = t(`missions.agents.${filter}`);
  const resetSearch = (resetFilter = false) => {
    criteria.setState({ query: "", filter: resetFilter ? "all" : filter });
    search.current?.focus();
  };
  function navigateSearch(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      if (!event.repeat) resetSearch();
    } else if (event.target === search.current && (event.key === "ArrowDown" || event.key === "Enter")) {
      event.preventDefault();
      if (event.repeat) return;
      // When the grid is empty, reach the least destructive recovery action without invoking it.
      const card = section.current?.querySelector<HTMLButtonElement>(".fleet-agent-grid [data-agent]");
      (card ?? event.currentTarget.querySelector("button"))?.focus();
    } else if (event.target !== search.current && event.key === "ArrowUp") {
      event.preventDefault();
      search.current?.focus();
    } else if (event.key === "Enter" && event.repeat) {
      event.preventDefault();
    }
  }
  const shortcuts: Shortcut[] = [];
  if (talk?.channel !== talkSession) {
    shortcuts.push({
      recipient: "*", channel: talkSession, id: "*", showDraft: !!talk, name: t("missions.talk.groupChat"),
      open: resume => {
        returnTo.current = { key: "*", resume };
        setTalk({ channel: talkSession });
      },
    });
  }
  if (controller && talkSession.conversations.size) {
    const visibleSet = talk ? null : new Set(visible);
    for (const row of agents) {
      if (row.readOnly) continue;
      const { item, slot, name, title, recipient, label } = row;
      const channel = talkSession.peek(recipient);
      if (!channel || channel === talk?.channel) continue;
      shortcuts.push({
        recipient, channel, id: item.leafId, showDraft: !visibleSet?.has(row),
        name: `#${slot} · ${name} · ${title}`, open: resume => startChat(item.leafId, recipient, label, resume),
      });
    }
  }

  return <section ref={section} className="fleet-agents" aria-label={t("missions.agents.title")}>
    <div className="fleet-agent-filters" role="group" aria-label={t("missions.agents.title")}>
      <button type="button" ref={groupButton} aria-expanded={!!talk} onClick={() => setTalk(talk ? null : { channel: talkSession })}>
        {talk ? "← " + t("missions.agents.title") : t("missions.talk.terminal")}
        {!talk && <ChatStatus channel={talkSession} />}
      </button>
      {talk && controller && <select ref={switcher} aria-label={t("missions.talk.switch")}
        value={direct ? participants[0]?.item.leafId ?? "" : "*"}
        onChange={event => {
          const id = event.currentTarget.value;
          if (id === "*") {
            returnTo.current = null;
            setTalk({ channel: talkSession });
          } else {
            const row = agents.find(row => row.item.leafId === id);
            if (row) startChat(id, row.recipient, row.label);
          }
        }}>
        <option value="*">{t("missions.talk.group")}<ChatStatus channel={talkSession} inline /></option>
        {direct && !participants.length && <option value="" disabled>{t("missions.talk.gone")}</option>}
        {agents.map(({ item, slot, name, title, readOnly, session, activity, recipient: key }) => {
          const channel = talkSession.peek(key);
          return <option key={key} value={item.leafId} disabled={readOnly}>
            #{slot}{activity === "waiting" && " · " + t("missions.talk.waiting")} · {name} · {title}
            {channel && <ChatStatus channel={channel} inline />}<UnreadOption session={session} />
          </option>;
        })}
      </select>}
      {!talk && filters.map(by => <button key={by} type="button" autoFocus={by === filter}
        data-filter={by} ref={filter === by ? selectedFilter : undefined}
        aria-pressed={filter === by} onClick={() => criteria.setState({ filter: by })}>
        {t(`missions.agents.${by}`)} <b>{results.filter(row => matches(row, by)).length}</b>
      </button>)}
    </div>
    {!talk && <div className="fleet-agent-search" onKeyDown={navigateSearch}
      onFocus={event => {
        if (event.target instanceof HTMLButtonElement) focused.current = { element: event.target };
      }}>
      <input ref={search} type="search" value={query} aria-label={t("missions.talk.findAgent")}
        placeholder={t("missions.agents.searchPlaceholder")} aria-controls={prefix + "grid"}
        aria-describedby={prefix + "results " + prefix + "search-hint"}
        onChange={event => criteria.setState({ query: event.currentTarget.value })} />
      <span className="mission-sr-only" id={prefix + "search-hint"}>
        {visible.length ? t("missions.agents.searchHint")
          : (query || filter !== "all") && t("missions.agents.recoveryHint")}
      </span>
      <span role="status" aria-atomic="true" id={prefix + "results"}>
        {!agents.length ? t("missions.agents.empty")
          : hiddenMatches ? t("missions.agents.filteredMatches", { filter: filterLabel, count: results.length })
          : !visible.length ? t("missions.agents.noMatch")
          : t("missions.agents.searchResults", { filter: filterLabel, count: visible.length, total: agents.length })}
      </span>
      {hiddenMatches && <button type="button" className="link" data-show-matches
        aria-controls={prefix + "grid"} aria-describedby={prefix + "results"}
        onClick={() => {
          criteria.setState({ filter: "all" });
          search.current?.focus();
        }}>
        {t("missions.agents.showMatches")}
      </button>}
      {!!query && <button type="button" className="link" onClick={() => resetSearch()}>
        {t("missions.groups.clearSearch")}
      </button>}
      {!visible.length && filter !== "all" && <button type="button" onClick={() => resetSearch(true)}>
        {t("missions.list.resetFilters")}
      </button>}
    </div>}
    <div className="fleet-chat-shortcuts fleet-delivery-shortcuts" aria-live="polite"
      onFocus={event => { focused.current = { element: event.target }; }}>
      {shortcuts.map(row => <DeliveryShortcut key={row.recipient} {...row} onSettled={onDeliverySettled} />)}
    </div>
    <div className="fleet-chat-shortcuts fleet-draft-shortcuts"
      onFocus={event => { focused.current = { element: event.target, recipient: buttonRecipient(event.target) }; }}>
      {shortcuts.map(row => row.showDraft && <DraftShortcut key={row.recipient} {...row} />)}
    </div>
    <Symbols prefix={prefix} includeGear={false} />
    {!talk && <PreviousChats session={talkSession} panes={agents.map(row => source.panes[row.item.leafId])}
      onPreviousFocus={(recipient, element) => { focused.current = { element, recipient }; }}
      onPreviousSettled={restoreLostFocus} />}
    {!talk && <FleetCliLaunch empty={!agents.length} />}
    {!talk && <TerminalLinks roster={roster} panes={source.panes} />}
    {talk ? <FleetTalk key={direct?.key ?? "all"} session={talk.channel} direct={direct} prefix={prefix} members={participants.map(({ item, recipient, slot, label, activity, estimated }) => ({
      pane: source.panes[item.leafId], slot, label, open: () => jump(item.tabId, item.leafId, recipient), activity, estimated,
    }))} /> : <>
    <div className="fleet-agent-grid" id={prefix + "grid"} onKeyDown={moveBetweenAgents}
      onFocus={event => {
        focused.current = { element: event.target, card: event.target.parentElement, recipient: buttonRecipient(event.target) };
      }}>
      {visible.map(({ item, recipient, title, name, activity, estimated, location, slot, unread, readOnly, label }) =>
        <AgentCard key={recipient} recipient={recipient} tabId={item.tabId} leafId={item.leafId} cwd={item.cwd}
          prefix={prefix} slot={slot} name={name} title={title} location={location} label={label}
          activity={activity} estimated={estimated} unread={unread} readOnly={readOnly}
          channel={talkSession.peek(recipient)} jump={jump} startChat={controller ? startChat : undefined} />)}
    </div>
    {visible.some(row => row.estimated) && <small className="muted">* {t("missions.agents.estimated")}</small>}
    </>}
    {!!others.length && <details className="fleet-agent-others" open={!agents.length}>
      <summary>{t("missions.agents.others")} ({others.length})</summary>
      {others.map(({ item, recipient, title, location, slot }) => <button type="button" key={item.leafId}
        onClick={() => jump(item.tabId, item.leafId, recipient)} title={item.cwd || title}>
        <span>#{slot}</span><b dir="auto">{title}</b><span dir="auto">{location}</span>
        <span>{source.panes[item.leafId].reconnecting ? t("terminal.overlay.reconnecting") : panePhaseText(item.phase)} ↗</span>
      </button>)}
    </details>}
  </section>;
});
