import { memo, useCallback, useContext, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createStore, useStore } from "zustand";
import { shallow } from "zustand/shallow";
import { ControllerContext } from "../../app/controllerContext";
import { DeskFigure } from "../../app/office/Desk";
import { useI18n } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { scopedSessionKey } from "../bridge/hostKeys";
import { inspectReviewedDraft, isDraftSendPending, REVIEWED_DRAFT_MAX_BYTES, subscribeDraftSends } from "../summary/draftSubmission";
import { createVisibleTicker } from "../visibleTicker";
import { activitySessionKey, markSessionsRead, sessionOutputRevision, useTerminalActivity } from "../terminal/activity";
import type { AgentActivity } from "../terminal/agentNames";
import { screenTextBoundary, screenTextTail } from "../terminal/screenExcerpt";
import type { SessionController } from "../terminal/sessionController";
import { fleetShell } from "./fleetShell";
import { recipientBlock } from "./recipientBlock";
import { fleetSearchFilter, foldMissionSearch } from "./viewUtils";

const tick = createVisibleTicker(1000);
const quoteTailLength = 600;
const singleLine = (value: string) => value.replace(/[\r\n\t\u2028\u2029]+/g, " ");

// Fleet drafts are already single-line. Keep one byte for Enter and select
// from the first incomplete character, including any joined emoji.
function overflowStart(text: string) {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(REVIEWED_DRAFT_MAX_BYTES - 1));
  return screenTextBoundary(text, read);
}

function normalizeDraftField(field: HTMLTextAreaElement): string {
  const raw = field.value;
  const value = singleLine(raw);
  if (value === raw) return value;

  // Replacing a textarea value moves the caret to the end. Map both boundaries
  // before updating the field, even if the normalized draft itself is unchanged.
  const { selectionStart, selectionEnd, selectionDirection } = field;
  const start = singleLine(raw.slice(0, selectionStart)).length;
  const end = selectionStart === selectionEnd ? start : singleLine(raw.slice(0, selectionEnd)).length;
  field.value = value;
  field.setSelectionRange(start, end, selectionDirection);
  return value;
}

type Member = { pane: PaneMeta; slot?: string; label: string; open: () => void; activity?: AgentActivity | null; estimated?: boolean | null };
type Recipient = Member & { key: string; activityKey: string | null };
type Screen = NonNullable<ReturnType<SessionController["agentScreen"]>> & { revision: number };
type DisplayScreen = Screen & { update?: "updating" | "changed" };
type HeldScreen = { screen: Screen; mode: "scroll" | "manual" };
type DraftPosition = { value: string; selection: Parameters<HTMLTextAreaElement["setSelectionRange"]> };
type Receipt = {
  key: string; inputKey: string; label: string;
  state: "pending" | "sent" | "check" | "dismissed"; detail?: string;
  // The latest attempt may be unconfirmed even after an earlier write of the same input.
  hasConfirmedWrite: boolean;
};
type Delivery = { receipt: Receipt; id: string; currentLabel?: string };
type FinderState = {
  query: string | null;
  filter: "waiting" | "unread" | null;
  cursor?: { key: string; position: number };
};
const closedFinder: FinderState = { query: null, filter: null };

type ChannelState = {
  text: string;
  savedSelection?: DraftPosition["selection"];
  lastQuote: { result: string; original: DraftPosition } | null;
  receipts: Receipt[];
  receiptData: string | null;
  finder: FinderState;
};

// Keep one undo step with its draft for the lifetime of this open fleet.
// Switching views discards terminal snapshots and all input authorizations.
function createChannel() {
  return createStore<ChannelState>(() => ({
    text: "", lastQuote: null, receipts: [], receiptData: null, finder: closedFinder,
  }));
}
export type FleetTalkChannel = ReturnType<typeof createChannel>;
type Conversation = { label: string; channel: FleetTalkChannel };

// Each card gets a separate editor and last send. A slow write on one host
// must not lock unrelated conversations. The pipeline still guards each PTY.
export function createFleetTalkSession() {
  const channels = new Map<string, Conversation>();
  return Object.assign(createChannel(), {
    peek: (key: string) => channels.get(key)?.channel,
    conversations: channels as ReadonlyMap<string, Conversation>,
    forAgent(key: string, label: string) {
      const channel = channels.get(key)?.channel ?? createChannel();
      // Retain a display name for disconnected drafts, never a pane, its screen or an input guard.
      channels.set(key, { label, channel });
      return channel;
    },
  });
}
export type FleetTalkSession = ReturnType<typeof createFleetTalkSession>;

// Only repeat warnings span views. Receipts, navigation and write guards stay bound to one view.
export function fleetRecipientKey(pane: PaneMeta, scope: "view" | "input" = "view") {
  return JSON.stringify([pane.hostId ?? "local", pane.sessionId,
    scope === "view" ? pane.viewId : null, scope === "view" ? pane.leafId : null,
    pane.agent?.agent, pane.agent?.pid, pane.agent?.detected_at_ms, pane.agent?.session_id]);
}

export function canWrite(pane: PaneMeta) {
  return !!pane.sessionId && !!pane.agent && !pane.readOnly && pane.phase === "live" && !pane.reconnecting &&
    (pane.ownerViewId == null || pane.ownerViewId === pane.viewId);
}

function chatState(s: ReturnType<FleetTalkChannel["getState"]>) {
  return s.receipts.some(row => row.state === "check") ? "check"
    : s.receipts.some(row => row.state === "pending") ? "pending" : s.text.trim() ? "draft" : null;
}

export function ChatStatus({ channel, inline }: { channel: FleetTalkChannel; inline?: boolean }) {
  const { t } = useI18n();
  const state = useStore(channel, chatState);
  if (!state) return null;
  const label = t(`missions.talk.${state}`);
  if (inline) return <> · {label}</>;
  return <span className="fleet-chat-status" data-chat-status={state} role="img" aria-label={label} title={label}>
    {state === "pending" ? "…" : state === "check" ? "!" : "●"}
  </span>;
}

function DeliveryAlertToggle({ channel, receipt, name }: {
  channel: FleetTalkChannel; receipt: Receipt; name: string;
}) {
  const { t } = useI18n();
  const button = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    // Reordering the result rows can detach the focused button.
    if (restoreFocus.current && document.activeElement === document.body) button.current?.focus();
    restoreFocus.current = false;
  }, [receipt]);
  if (receipt.state !== "check" && receipt.state !== "dismissed") return null;
  const dismissed = receipt.state === "dismissed";
  const action = t(dismissed ? "missions.talk.restoreAlert" : "missions.talk.dismissAlert");
  return <button type="button" className="link fleet-delivery-toggle" ref={button}
    aria-label={action + " · " + name} onClick={event => {
      // Match this attempt by identity. A late click must never silence a new failure.
      if (!channel.getState().receipts.includes(receipt)) return;
      restoreFocus.current = event.currentTarget === document.activeElement;
      channel.setState(previous => ({
        receipts: previous.receipts.map((row): Receipt => row === receipt
          ? { ...row, state: dismissed ? "check" : "dismissed" } : row),
      }));
    }}>{action}</button>;
}

type PreviousChatEvents = {
  onPreviousFocus?: (recipient: string, element: HTMLElement) => void;
  onPreviousSettled?: (recipient: string) => void;
};

function UnavailableChat({ channel, label, recipient, onPreviousFocus, onPreviousSettled }:
  Conversation & PreviousChatEvents & { recipient: string }) {
  const { t } = useI18n();
  const snapshot = useStore(channel);
  const state = chatState(snapshot) ?? (snapshot.receipts.some(row => row.state === "dismissed") ? "dismissed" : null);
  useLayoutEffect(() => {
    // A pending write may finish after disconnection, without changing the roster.
    if (!state) onPreviousSettled?.(recipient);
  }, [state, onPreviousSettled, recipient]);
  if (!state) return null;
  return <details className="fleet-chat-previous" onFocus={event => onPreviousFocus?.(recipient, event.target)}>
    <summary>{t("missions.talk.previous")} · <bdi>{label}</bdi> · {t(`missions.talk.${state}`)}</summary>
    {snapshot.receipts.map(row => row.detail && <p key={row.key}>
      {row.detail}
      <DeliveryAlertToggle channel={channel} receipt={row} name={label} />
    </p>)}
    <textarea readOnly rows={2} dir="auto" aria-label={label} value={snapshot.text} />
  </details>;
}

export function PreviousChats({ session, panes, ...events }: PreviousChatEvents & {
  session: FleetTalkSession; panes: (PaneMeta | undefined)[];
}) {
  const controller = useContext(ControllerContext);
  if (!session.conversations.size) return null;
  const available = new Set<string>();
  for (const pane of panes) {
    if (controller && pane && canWrite(pane)) available.add(fleetRecipientKey(pane));
  }
  return <>{Array.from(session.conversations, ([key, entry]) =>
    available.has(key) ? null : <UnavailableChat key={key} recipient={key} {...entry} {...events} />)}</>;
}

function ScreenBubble({ id, label, text, paused, onPause, statusId }: {
  id: string; label: string; text: string; paused?: HeldScreen["mode"]; onPause: (value: boolean) => void; statusId?: string;
}) {
  const body = useRef<HTMLPreElement>(null);
  const lastTop = useRef(0);
  useLayoutEffect(() => {
    const node = body.current;
    if (node && !paused) node.scrollTop = node.scrollHeight;
  }, [text, paused]);
  return <pre id={id} tabIndex={0} ref={body} dir="auto" data-paused={paused} aria-label={label} aria-describedby={statusId}
    onKeyDown={event => {
      if (!paused || event.key !== "End" || event.defaultPrevented || event.shiftKey || event.altKey ||
        event.ctrlKey || event.metaKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat) onPause(false);
    }}
    onScroll={({ currentTarget: node }) => {
      // A manually frozen screen stays readable even when scrolling to its last line.
      if (paused === "manual") return;
      const bottom = node.scrollHeight - node.clientHeight;
      const previous = lastTop.current;
      lastTop.current = node.scrollTop;
      // A wider card may clamp the scroll position. Only scrolling down to the end resumes output.
      if (bottom <= 0 || (paused && node.scrollTop <= previous)) return;
      const aboveBottom = bottom - node.scrollTop > 1;
      if (aboveBottom !== !!paused) onPause(aboveBottom);
    }}>{text}</pre>;
}

type CardActions = {
  open: (key: string) => void;
  markRead: (key: string, screen: Screen, outputId: string) => boolean;
  pick: (key: string, checked: boolean) => void;
  hold: (key: string, value?: HeldScreen) => void;
  quote: (excerpt: string) => void;
};

function UnreadOutput({ session, recipient, label, outputId, screen, blocked, actions }: {
  session: string; recipient: string; label: string; outputId: string; screen?: Screen;
  blocked: boolean; actions: CardActions;
}) {
  const { t } = useI18n();
  const unread = useTerminalActivity(state => state.unread.has(session));
  const [stale, setStale] = useState(false);
  const pressed = useRef<Screen | undefined>(undefined);
  const focused = useRef(false);
  useLayoutEffect(() => {
    if (!unread || blocked) {
      if (focused.current && document.activeElement === document.body) {
        document.getElementById(outputId)?.focus({ preventScroll: true });
      }
      focused.current = false;
      if (!unread) {
        pressed.current = undefined;
        if (stale) setStale(false);
      }
    }
  }, [unread, blocked, outputId, stale]);
  if (!unread) return null;
  const statusId = outputId + "-unread";
  return <div className="fleet-talk-read">
    <small role="status" id={statusId}>{t(blocked ? "missions.talk.readLatest"
      : stale ? "missions.talk.readChanged" : "missions.agents.unread")}</small>
    <button type="button" disabled={blocked} aria-controls={outputId} aria-describedby={statusId}
      aria-label={t("missions.talk.markReadFor", { name: label })}
      onFocus={() => { focused.current = true; }}
      onBlur={() => { focused.current = false; }}
      onPointerDown={() => { pressed.current = screen; }}
      onPointerCancel={() => { pressed.current = undefined; }}
      onKeyDown={event => {
        if (!event.repeat && (event.key === " " || event.key === "Enter")) pressed.current = screen;
      }}
      onClick={event => {
        const reviewed = pressed.current ?? screen;
        pressed.current = undefined;
        if (blocked || !reviewed || event.detail > 1) return;
        if (reviewed !== screen || !actions.markRead(recipient, reviewed, outputId)) {
          setStale(true);
        }
      }}>
      {t("missions.talk.markRead")}
    </button>
  </div>;
}

function selectedOutput(button: HTMLButtonElement): string | undefined {
  const selection = button.ownerDocument.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const output = button.closest("article")?.querySelector("pre");
  if (!output) return;
  // A drag can span cards. Clip a copy so neither neighbouring output nor controls enter the draft.
  const range = selection.getRangeAt(0).cloneRange();
  if (!range.intersectsNode(output)) return;
  if (!output.contains(range.startContainer)) range.setStart(output, 0);
  if (!output.contains(range.endContainer)) range.setEnd(output, output.childNodes.length);
  return singleLine(range.toString()).trim();
}

const TalkCard = memo(function TalkCard({ recipient, session, leafId, writable, blocked, label, activity, estimated, prefix, outputId,
  screen, update, paused, picked, busy, connected, deliveryId, deliveryState, actions }: {
  recipient: string; session?: string | null; leafId: string; writable: boolean; blocked?: string; label: string; activity: Member["activity"]; estimated: Member["estimated"];
  prefix: string; outputId: string; screen?: Screen; update?: DisplayScreen["update"];
  paused?: HeldScreen["mode"]; picked: boolean; busy: boolean; connected: boolean;
  deliveryId?: string; deliveryState?: Receipt["state"]; actions: CardActions;
}) {
  const { t } = useI18n();
  const pressedQuote = useRef<{ keyboard: boolean; text: string } | null>(null);
  function quoteText(button: HTMLButtonElement) {
    if (!screen?.text) return "";
    const excerpt = selectedOutput(button) ?? screenTextTail(singleLine(screen.text), quoteTailLength);
    return excerpt ? t("missions.talk.quoted", { label, excerpt }) : "";
  }
  const quoteHint = t("missions.talk.quoteHint", { count: quoteTailLength });
  const statusId = update ? outputId + "-status" : undefined;
  const deliveryStatusId = deliveryId && deliveryId + "-status";
  // 고를 수 없는 이유는 꺼진 체크박스의 설명으로도 잇는다 — 보이는 글만으로는 어느 조작에 딸린 말인지 전해지지 않는다.
  const blockedId = blocked && outputId + "-blocked";
  const openLabel = t(writable ? "missions.agents.open" : "missions.agents.observe");
  return <article id={deliveryId} data-picked={picked || undefined} style={fleetShell("pane-" + leafId)}>
    <label>
      <input type="checkbox" checked={picked} disabled={busy || !connected || !writable || !screen}
        aria-describedby={[blockedId, deliveryStatusId].filter(Boolean).join(" ") || undefined}
        onChange={event => actions.pick(recipient, event.target.checked)} />
      <DeskFigure prefix={prefix} compact output={activity === "working"} />
      <b>{label}</b>
      {update && <small id={statusId} data-screen-update={update}>
        {t(update === "updating" ? "missions.talk.screenUpdating" : "missions.talk.screenChanged")}
      </small>}
      {activity && <small data-activity={activity} title={estimated ? t("missions.agents.estimated") : undefined}>
        {t(activity === "waiting" ? "missions.talk.waiting" : `missions.agents.${activity}`)}{estimated && " *"}
      </small>}
    </label>
    {/* shortcut: 줄바꿈 규칙을 fleetAgents.css 대신 여기 둔다(긴 기기 이름·경로가 카드 밖으로 넘친다), 그 스타일시트를 다음에 고칠 때 옮긴다. */}
    {blocked && <small id={blockedId} data-recipient-blocked style={{ overflowWrap: "anywhere" }}>{blocked}</small>}
    {deliveryState && <small id={deliveryStatusId} data-last-send={deliveryState}>
      {t("missions.talk.lastSend")} · {t(`missions.talk.${deliveryState}`)}
    </small>}
    <ScreenBubble id={outputId} label={paused ? t("missions.talk.pausedFor", { name: label }) : label}
      statusId={statusId} text={screen?.text || t("missions.fleet.waitingOutput")}
      paused={paused} onPause={pause => actions.hold(recipient, pause && screen ? { screen, mode: "scroll" } : undefined)} />
    <footer>
      {/* Named per terminal like the freeze button: equal names on every card cannot be told apart in a button list. */}
      <button type="button" aria-label={openLabel + " · " + label} onClick={() => actions.open(recipient)}>
        {openLabel} ↗
      </button>
      <button type="button" className={paused ? "link" : "fleet-talk-freeze"} aria-controls={outputId}
        disabled={!paused && !screen?.text} aria-keyshortcuts={paused ? "End" : undefined}
        aria-label={t(paused ? "missions.talk.latestFor" : "missions.talk.freezeFor", { name: label })} onClick={event => {
          event.currentTarget.closest("article")?.querySelector("pre")?.focus({ preventScroll: true });
          actions.hold(recipient, !paused && screen ? { screen, mode: "manual" } : undefined);
        }}>
        {paused ? t("missions.talk.latest") + " ↓" : t("missions.talk.freeze")}
      </button>
      <button type="button" disabled={busy || !screen?.text} title={quoteHint} aria-description={quoteHint}
        aria-label={t("missions.talk.quote") + " · " + label}
        onPointerDown={event => {
          // The selection, live output and card label can all change before click.
          if (event.button === 0) pressedQuote.current = { keyboard: false, text: quoteText(event.currentTarget) };
        }}
        onPointerCancel={() => { pressedQuote.current = null; }}
        onBlur={() => { pressedQuote.current = null; }}
        onKeyDown={event => {
          if (!event.repeat && (event.key === " " || event.key === "Enter")) {
            pressedQuote.current = { keyboard: true, text: quoteText(event.currentTarget) };
          }
        }}
        onClick={event => {
          const pressed = pressedQuote.current;
          pressedQuote.current = null;
          if (busy || !screen?.text) return;
          const quote = pressed && pressed.keyboard === (event.detail === 0) ? pressed.text : quoteText(event.currentTarget);
          if (quote) actions.quote(quote);
        }}>{t("missions.talk.quote")}</button>
    </footer>
    {session && <UnreadOutput session={session} recipient={recipient} label={label} outputId={outputId}
      screen={screen} blocked={!connected || !screen?.text || !!paused || !!update} actions={actions} />}
  </article>;
});

export type DirectRecipient = { key: string; guard: () => boolean };

type FinderCard = NonNullable<FinderState["cursor"]> & { activity: Member["activity"]; session: Recipient["activityKey"] };

// Changes outside the query should update this shortcut without rerendering the search field.
function WidenFinder({ id, cards, results, filter, onClear }: {
  id: string;
  cards: FinderCard[]; results: FinderCard[]; filter: NonNullable<FinderState["filter"]>;
  onClear: (first?: FinderCard) => void;
}) {
  const { t } = useI18n();
  const outside = useMemo(() => {
    const included = new Set(results);
    return cards.filter(row => !included.has(row) && (filter === "unread" || row.activity === "waiting"));
  }, [cards, results, filter]);
  const count = useTerminalActivity(({ unread }) => filter === "waiting" ? outside.length
    : outside.reduce((total, row) => row.session && unread.has(row.session) ? total + 1 : total, 0));
  return <button type="button" className="link fleet-talk-widen" id={id + "-widen"} aria-controls={id + "-result"}
    onClick={() => {
      const { unread } = useTerminalActivity.getState();
      onClear(filter === "waiting" ? outside[0] : outside.find(row => row.session && unread.has(row.session)));
    }}>
    {count ? t(filter === "waiting" ? "missions.talk.moreWaiting" : "missions.talk.moreUnread", { count })
      : t("missions.groups.clearSearch")}
  </button>;
}

// Find within the labelled cards, without filtering recipients or remounting paused screens.
const RecipientFinder = memo(function RecipientFinder({ session, members, grid, search, advanceAfterRead }: {
  session: FleetTalkChannel;
  members: Recipient[]; grid: RefObject<HTMLDivElement | null>;
  search: RefObject<HTMLInputElement>;
  advanceAfterRead: RefObject<((key: string) => boolean) | null>;
}) {
  const { t } = useI18n();
  const { query, filter, cursor } = useStore(session, state => state.finder);
  const updateFinder = useCallback((patch: Partial<FinderState>) => {
    session.setState(state => ({ finder: { ...state.finder, ...patch } }));
  }, [session]);
  const setCursor = useCallback((row: FinderState["cursor"]) => {
    // Never persist a full result row or a reference to a card across conversations.
    updateFinder({ cursor: row && { key: row.key, position: row.position } });
  }, [updateFinder]);
  const open = query !== null;
  const opener = useRef<HTMLButtonElement | null>(null);
  const findButton = useRef<HTMLButtonElement>(null);
  const destination = useRef<HTMLElement | null>(null);
  const id = useId();
  const needle = foldMissionSearch(query?.trim() ?? "");
  const cards = useMemo(() => members.map(({ label, key, slot, pane, activity, activityKey }, position) => ({
    key, label, slot, position, activity, session: activityKey,
    searchText: open ? foldMissionSearch([label, pane.hostId || "local", pane.cwd].join(" ")) : "",
  })), [members, open]);
  const results = useMemo(() => needle ? cards.filter(fleetSearchFilter(needle)) : cards, [cards, needle]);
  const waitingResults = useMemo(() => results.filter(row => row.activity === "waiting"), [results]);
  // Keep the same result rows when only other terminals' unread markers change.
  const selectUnreadResults = useMemo(() => {
    let seen: ReadonlySet<string> | undefined;
    let matches: typeof results = [];
    return ({ unread }: { unread: ReadonlySet<string> }) => {
      const previous = seen;
      if (previous === unread) return matches;
      seen = unread;
      if (!previous || results.some(({ session }) => session && previous.has(session) !== unread.has(session))) {
        matches = results.filter(row => row.session && unread.has(row.session));
      }
      return matches;
    };
  }, [results]);
  const unreadResults = useTerminalActivity(selectUnreadResults);
  const filters = {
    waiting: { rows: waitingResults, label: "missions.talk.waiting", hint: "missions.talk.waitingHint", empty: "missions.talk.noWaiting" },
    unread: { rows: unreadResults, label: "missions.agents.unread", hint: "missions.talk.unreadHint", empty: "missions.talk.noUnread" },
  } as const;
  const mode = filter ? filters[filter] : null;
  const matches = open ? (mode?.rows ?? results) : [];
  // Follow the agent across tab moves. If it leaves the results, continue from its slot and wrap.
  let index = cursor ? matches.findIndex(row => row.key === cursor.key) : 0;
  if (cursor && index < 0) {
    index = Math.max(0, matches.findIndex(row => row.position >= cursor.position));
  }
  const match = matches[index];
  const widenId = filter && needle ? id + "-widen" : undefined;
  useLayoutEffect(() => {
    if (cursor?.key !== match?.key || cursor?.position !== match?.position) setCursor(match);
  }, [cursor, match, setCursor]);
  useLayoutEffect(() => {
    // Restoring a search must not take focus from the conversation selector or draft.
    if (open && opener.current) search.current?.focus();
  }, [open, search]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    const lostCard = destination.current && !destination.current.isConnected;
    if (lostCard) destination.current = null;
    if ((lostCard && focused === document.body) ||
      (focused?.parentElement === search.current?.parentElement && focused?.matches('button[aria-disabled="true"]'))) {
      search.current?.focus({ preventScroll: true });
    }
  }, [members, matches.length]);

  function move(delta: number) {
    if (matches.length > 1) setCursor(matches[(index + delta + matches.length) % matches.length]);
  }
  function reveal(position: number) {
    const card = grid.current?.children.item(position);
    const box = card?.querySelector("input");
    const target = !filter && box && !box.disabled ? box : card?.querySelector("pre");
    destination.current = target ?? null;
    target?.focus({ preventScroll: true });
    card?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
  // Only an explicit acknowledgement advances focus. Background unread changes must not interrupt typing.
  useImperativeHandle(advanceAfterRead, () => (key: string) => {
    if (filter !== "unread") return false;
    const from = unreadResults.find(row => row.key === key);
    if (!from) return false;
    // All views of the acknowledged session lose their marker together.
    const stillUnread = useTerminalActivity.getState().unread;
    const remaining = unreadResults.filter(row => row.session && stillUnread.has(row.session));
    const next = remaining.find(row => row.position > from.position) ?? remaining[0];
    setCursor(next);
    if (next) reveal(next.position);
    else {
      destination.current = null;
      search.current?.focus();
    }
    return true;
  });
  function jump() {
    if (match) reveal(match.position);
  }
  function close() {
    destination.current = null;
    session.setState({ finder: closedFinder });
    (opener.current ?? findButton.current)?.focus();
    opener.current = null;
  }
  return <div className="fleet-talk-find" onKeyDown={event => {
    if (!open || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) close();
    } else if (widenId && event.target instanceof HTMLElement && event.target.id === widenId) {
      if (event.key === "ArrowUp" || (event.key === "Enter" && event.repeat)) {
        event.preventDefault();
        if (event.key === "ArrowUp") search.current?.focus();
      }
    } else if (event.target === search.current && ["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) {
      event.preventDefault();
      if (!match && widenId && event.key !== "ArrowUp") {
        if (!event.repeat) document.getElementById(widenId)?.focus();
      } else if (event.key !== "Enter") move(event.key === "ArrowDown" ? 1 : -1);
      else if (!event.repeat) jump();
    }
  }}>
    <button type="button" className="link" aria-expanded={open} ref={findButton}
      onClick={event => {
        if (open) return close();
        opener.current = event.currentTarget;
        updateFinder({ query: "" });
      }}>
      {t(open ? "missions.talk.closeFind" : "missions.talk.findAgent")}
    </button>
    {open && <>
      <input type="search" ref={search} value={query} aria-label={t("missions.talk.findAgent")}
        placeholder={t("missions.talk.findPlaceholder")}
        aria-describedby={id + "-hint " + id + "-return " + id + "-result" + (widenId ? " " + widenId : "")}
        onChange={event => {
          const value = event.currentTarget.value;
          updateFinder({ query: value, cursor: foldMissionSearch(value.trim()) === needle ? cursor : undefined });
        }} />
      <span id={id + "-hint"} className="mission-sr-only">
        {t(!match && widenId ? "missions.talk.widenHint" : mode?.hint ?? "missions.talk.findHint")}
      </span>
      {[-1, 1].map(delta => <button key={delta} type="button" aria-disabled={matches.length < 2}
        tabIndex={matches.length > 1 ? 0 : -1} aria-keyshortcuts={delta < 0 ? "ArrowUp" : "ArrowDown"}
        aria-label={t(delta < 0 ? "missions.talk.previousAgent" : "missions.talk.nextAgent")}
        onMouseDown={event => { if (matches.length < 2) event.preventDefault(); }}
        onClick={() => move(delta)}>{delta < 0 ? "↑" : "↓"}</button>)}
      <button type="button" aria-disabled={!match} tabIndex={match ? 0 : -1}
        onMouseDown={event => { if (!match) event.preventDefault(); }} onClick={jump}>
        {t("missions.talk.findCard")}
      </button>
    </>}
    {(["waiting", "unread"] as const).map(kind => {
      const { rows, label } = filters[kind];
      return <button key={kind} type="button" className={`fleet-talk-${kind}`} aria-pressed={filter === kind}
        data-has-results={rows.length > 0 || undefined}
        aria-controls={open ? id + "-result" : undefined}
        onClick={event => {
          if (!open) opener.current = event.currentTarget;
          else search.current?.focus();
          updateFinder({ query: query ?? "", filter: filter === kind ? null : kind });
        }}>
        {t(label)} ({rows.length})
      </button>;
    })}
    {filter && needle && <WidenFinder id={id} cards={cards} results={results} filter={filter} onClear={first => {
      search.current?.focus();
      updateFinder({ query: "", cursor: first ? { key: first.key, position: first.position } : cursor });
    }} />}
    {open && <small id={id + "-return"}>{t("missions.talk.returnToSearch")}</small>}
    {open && <span id={id + "-result"} role="status" aria-atomic="true">
      {match ? <>{index + 1} / {matches.length} · <bdi>{match.label}</bdi></>
        : t(mode?.empty ?? "missions.agents.noMatch")}
    </span>}
  </div>;
});

type ChangeNavigation = {
  focus: (output: HTMLElement) => void;
  move: (direction: -1 | 1) => boolean;
};

type PausedUpdate = NonNullable<DisplayScreen["update"]> | "paused";
const noPausedUpdates: ReadonlyMap<string, PausedUpdate> = new Map();

// Keep shortcuts in card order so new output never moves a target under the pointer.
const PausedScreens = memo(function PausedScreens({ members, updates, outputId, input, navigation }: {
  members: Recipient[]; updates: ReadonlyMap<string, PausedUpdate>;
  outputId: (index: number) => string; input: RefObject<HTMLTextAreaElement | null>;
  navigation: RefObject<ChangeNavigation | null>;
}) {
  const { t } = useI18n();
  const shortcuts = useRef<HTMLDivElement>(null);
  const lastJump = useRef<HTMLElement | null>(null);
  const [anchor, setAnchor] = useState<string>();
  const held = updates.size ? members.flatMap(({ key, label }, index) => {
    const update = updates.get(key);
    return update ? [{ key, label, index, id: outputId(index), update }] : [];
  }) : [];
  const changed = held.filter(row => row.update === "changed");
  const rememberOutput = useCallback((output: HTMLElement) => {
    const card = members.find((_, index) => outputId(index) === output.id);
    if (!card) return;
    lastJump.current = output;
    setAnchor(card.key);
  }, [members, outputId]);
  useLayoutEffect(() => {
    if (!held.length && anchor) setAnchor(undefined);
    // Freeze focuses the bubble before the first held screen exists. Scrolling
    // an already focused bubble also leaves us without another focus event.
    const focused = document.activeElement;
    if (held.length && !anchor && focused instanceof HTMLPreElement) rememberOutput(focused);
    if (!lastJump.current || lastJump.current.isConnected) return;
    lastJump.current = null;
    if (document.activeElement === document.body) {
      (shortcuts.current?.querySelector<HTMLButtonElement>(".fleet-talk-jumps button") ?? input.current)?.focus();
    }
  }, [rememberOutput, updates, input, held.length, anchor]);

  function reveal(id: string) {
    const output = document.getElementById(id);
    if (!output) return;
    output.focus({ preventScroll: true });
    output.closest("article")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
  const position = anchor ? members.findIndex(row => row.key === anchor) : -1;
  const previous = changed.filter(row => row.index < position).at(-1) ?? changed.at(-1);
  const next = changed.find(row => row.index > position) ?? changed[0];
  useImperativeHandle(navigation, (): ChangeNavigation => ({
    focus(output) {
      if (held.length) rememberOutput(output);
    },
    move(direction) {
      const target = direction < 0 ? previous : next;
      if (!target) return false;
      reveal(target.id);
      return true;
    },
  }));
  return <div className="fleet-talk-changes" ref={shortcuts}>
    <span role="status" aria-atomic="true">
      {!!held.length && t("missions.talk.pausedSummary", { count: held.length, changed: changed.length })}
    </span>
    {held.length > 1 && <div className="fleet-talk-change-nav">
      {([-1, 1] as const).map(direction => {
        const target = direction < 0 ? previous : next;
        const label = t(direction < 0 ? "missions.talk.previousChange" : "missions.talk.nextChange");
        return <button key={direction} type="button" aria-disabled={!target} tabIndex={target ? 0 : -1}
          aria-controls={target?.id} aria-label={target ? label + " · " + target.label : label}
          aria-keyshortcuts={direction < 0 ? "Alt+ArrowUp" : "Alt+ArrowDown"}
          title={label + (direction < 0 ? " (Alt+↑)" : " (Alt+↓)")}
          onFocus={event => { lastJump.current = event.currentTarget; }}
          onClick={() => { if (target) reveal(target.id); }}>
          {direction < 0 ? "↑ " : "↓ "}{label}
        </button>;
      })}
    </div>}
    {!!held.length && <div className="fleet-talk-jumps">
      {held.map(({ key, id, label, update }) =>
        <button key={key} type="button" title={label} aria-controls={id} aria-describedby={id + "-pause"}
          aria-current={anchor === key ? "location" : undefined}
          aria-keyshortcuts={changed.length ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          data-output={update} aria-label={t("missions.talk.findCardFor", { name: label })}
          onFocus={event => {
            lastJump.current = event.currentTarget;
            setAnchor(key);
          }}
          onClick={() => reveal(id)}>
          <bdi>{label}</bdi>
          <span id={id + "-pause"}>{t(update === "changed" ? "missions.talk.screenChanged"
            : update === "updating" ? "missions.talk.screenUpdating" : "missions.talk.screenPaused")}</span>
          <span aria-hidden="true">↑</span>
        </button>)}
    </div>}
  </div>;
}, (before, after) => before.members === after.members && before.outputId === after.outputId &&
  before.input === after.input && before.navigation === after.navigation && shallow(before.updates, after.updates));

export function FleetTalk({ members, prefix, session, direct }: {
  members: Member[]; prefix: string; session: FleetTalkChannel; direct?: DirectRecipient;
}) {
  const { t, language } = useI18n();
  const controller = useContext(ControllerContext);
  const [screens, setScreens] = useState(() => new Map<string, DisplayScreen>());
  const [paused, setPaused] = useState(() => new Map<string, HeldScreen>());
  // The shortcut list only needs the status of held screens. Keep live output out of its props.
  const pausedUpdates = useMemo(() => {
    if (direct || !paused.size) return noPausedUpdates;
    const updates = new Map<string, PausedUpdate>();
    for (const key of paused.keys()) updates.set(key, screens.get(key)?.update ?? "paused");
    return updates;
  }, [direct, paused, screens]);
  const [selected, setSelected] = useState(() => new Map<string, () => boolean>());
  const [changed, setChanged] = useState(false);
  // Typing in the group finder should only rerender the finder.
  const text = useStore(session, state => state.text);
  const receipts = useStore(session, state => state.receipts);
  const receiptData = useStore(session, state => state.receiptData);
  const receiptId = useId();
  const roster = useMemo(() => {
    const rows = members.map(member => {
      const { pane } = member;
      return { ...member, key: fleetRecipientKey(pane),
        activityKey: pane.sessionId && activitySessionKey(pane.hostId, pane.sessionId) };
    });
    const byKey = new Map(rows.map(row => [row.key, row] as const));
    return { rows, byKey, signature: JSON.stringify(rows.map(({ pane, key }) => [key, canWrite(pane)])) };
  }, [members]);
  const { deliveries, results, counts, dismissed, sentInputs } = useMemo(() => {
    // Slot numbers and titles can change after a send. Only the original agent can own its result.
    const deliveries = new Map<string, Delivery>();
    const sentInputs = new Set<string>();
    const groups: Record<Receipt["state"], Delivery[]> = { check: [], pending: [], dismissed: [], sent: [] };
    receipts.forEach((row, index) => {
      const delivery = { receipt: row, id: receiptId + "-" + index, currentLabel: roster.byKey.get(row.key)?.label };
      deliveries.set(row.key, delivery);
      if (row.hasConfirmedWrite) sentInputs.add(row.inputKey);
      groups[row.state].push(delivery);
    });
    const counts = { total: receipts.length, check: groups.check.length, pending: groups.pending.length, sent: groups.sent.length };
    return {
      deliveries, counts, sentInputs, dismissed: groups.dismissed.length,
      results: [...groups.check, ...groups.pending, ...groups.dismissed, ...groups.sent],
    };
  }, [receipts, receiptId, roster]);
  const draft = useMemo(() => inspectReviewedDraft(text), [text]);
  const draftErrorId = useId();
  const targetErrorId = useId();
  const draftError = draft.error === "summary.draftTooLong"
    ? t("missions.talk.tooLong", { excess: draft.excess.toLocaleString(language) })
    : draft.error === "summary.draftControlChars" ? t(draft.error) : null;
  const busy = counts.pending > 0;
  const [editNotice, setEditNotice] = useState<"missions.talk.draftUpdated" | "missions.talk.undoSkipped" | null>(null);
  const draftUpdatedId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const editorVisited = useRef(false);
  const lastQuote = useStore(session, state => state.lastQuote);
  const displayedDraft = useRef(text);
  // A live screen refresh must not replace a native edit that hasn't fired input.
  // Quotes and undo can restore the same stored text after a native edit.
  useLayoutEffect(() => {
    const field = input.current;
    if (field && field.value !== text) field.value = text;
    displayedDraft.current = text;
  }, [session, text, lastQuote, busy]);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    const { savedSelection } = session.getState();
    editorVisited.current = !!savedSelection;
    // Restore the insertion point without taking focus from search or a delivery check.
    if (savedSelection) field.setSelectionRange(...savedSelection);
    else if (field.value) field.setSelectionRange(field.value.length, field.value.length);
    return () => {
      // Save only when leaving the chat. Cursor movement must not rerender the fleet.
      const draft = session.getState();
      // A send can settle before React commits the cleared field. Never revive that draft.
      if (draft.text !== displayedDraft.current) return;
      const edited = field.value !== draft.text;
      if (!editorVisited.current && !edited) return;
      if (edited && (field.readOnly || draft.receipts.some(row => row.state === "pending"))) return;
      const value = edited ? normalizeDraftField(field) : draft.text;
      const position: ChannelState["savedSelection"] = value
        ? [field.selectionStart, field.selectionEnd, field.selectionDirection] : undefined;
      if (edited) session.setState({ text: value, lastQuote: null, savedSelection: position });
      else if (!shallow(draft.savedSelection, position)) session.setState({ savedSelection: position });
    };
  }, [session]);
  const canUndoQuote = !busy && lastQuote?.result === text;
  const remainingId = useId();
  const remaining = !draft.error && !busy && (canUndoQuote || draft.remainingBytes <= 512)
    ? t("missions.talk.remainingBytes", { count: draft.remainingBytes.toLocaleString(language) }) : null;
  const quoteCaret = useRef<DraftPosition | null>(null);
  useLayoutEffect(() => {
    const caret = quoteCaret.current;
    quoteCaret.current = null;
    const field = input.current;
    if (!caret || !field || field.value !== caret.value) return;
    field.focus();
    field.setSelectionRange(...caret.selection);
  });
  const grid = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const advanceAfterRead = useRef<((key: string) => boolean) | null>(null);
  const changeNavigation = useRef<ChangeNavigation | null>(null);
  const firstDelivery = useRef<HTMLParagraphElement>(null);
  const initial = useRef(counts.sent === counts.total ? direct : undefined);
  const mounted = useRef(false);
  const outputId = useCallback((index: number) => receiptId + "-output-" + index, [receiptId]);
  const latest = useRef(roster);
  const held = useRef(paused);
  const refreshNow = useRef<(() => void) | null>(null);
  const hasMembers = members.length > 0;
  useLayoutEffect(() => { latest.current = roster; }, [roster]);
  // Reflow can hide the last line even when the terminal text hasn't changed.
  // Share one observer across the chat and leave frozen reading positions alone.
  useLayoutEffect(() => {
    const container = grid.current;
    if (!container || !hasMembers || typeof ResizeObserver === "undefined") return;
    let active = true;
    const observer = new ResizeObserver(entries => {
      if (!active) return;
      for (const { target } of entries) {
        if (!container.contains(target) || target.hasAttribute("data-paused")) continue;
        const height = target.scrollHeight;
        if (height - target.clientHeight - target.scrollTop > 1) target.scrollTop = height;
      }
    });
    container.querySelectorAll("pre").forEach(bubble => observer.observe(bubble));
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [hasMembers, roster.signature]);
  // Screen content stays inside the open conversation. Reuse the rendered text
  // while the PTY sequence is unchanged. No background reads in hidden windows.
  useLayoutEffect(() => {
    mounted.current = true;
    // Review unconfirmed writes before pending ones. Later replies must not interrupt typing.
    firstDelivery.current?.focus();
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (!controller || !hasMembers) {
      if (!hasMembers && initial.current) {
        initial.current = undefined;
        setChanged(true);
      }
      setScreens(old => old.size ? new Map() : old);
      return;
    }
    let previous: Map<string, DisplayScreen> | undefined;
    const refresh = () => {
      if (document.hidden) return;
      const next = new Map<string, DisplayScreen>();
      let updated = false;
      for (const { pane, key } of latest.current.rows) {
        const old = previous?.get(key);
        const revision = pane.sessionId ? sessionOutputRevision(pane.sessionId, pane.hostId) : 0;
        if (old) {
          // Keep the last reviewed sequence while xterm applies a record or the
          // user reads earlier output. Neither condition authorizes a write.
          const seq = controller.draftOutputSeq(pane.viewId);
          if (seq == null && !controller.agentScreenUpdating(pane.viewId)) continue;
          const frozen = held.current.get(key);
          if (seq == null || frozen) {
            // A later in-flight write must not remove a known change or its focused shortcut.
            const changedWhilePaused = frozen && (seq == null ? old.update === "changed"
              : seq !== frozen.screen.seq || revision !== frozen.screen.revision);
            const update = changedWhilePaused ? "changed" : seq == null ? "updating" : undefined;
            if (old.update !== update) updated = true;
            next.set(key, old.update === update ? old : { ...old, update });
            continue;
          }
          if (seq === old.seq && revision === old.revision && !old.update) {
            next.set(key, old);
            continue;
          }
        }
        const screen = controller.agentScreen(pane.viewId);
        if (screen) {
          next.set(key, { ...screen, revision });
          updated = true;
        }
      }
      if (updated || previous?.size !== next.size) {
        previous = next;
        setScreens(next);
      }
      // Consume a card click once. Later snapshots and reconnects cannot reselect it.
      const requested = initial.current;
      if (requested) {
        initial.current = undefined;
        const match = latest.current.byKey.get(requested.key);
        if (match && canWrite(match.pane) && next.has(requested.key) && requested.guard()) {
          setSelected(new Map([[requested.key, requested.guard]]));
          input.current?.focus();
        } else {
          setChanged(true);
        }
      }
    };
    refreshNow.current = refresh;
    const stop = tick(refresh);
    return () => {
      refreshNow.current = null;
      stop();
    };
  }, [controller, hasMembers]);
  useLayoutEffect(() => {
    held.current = paused;
    refreshNow.current?.();
  }, [controller, roster.signature, paused]);

  // Two views of one terminal share a single input channel, including sends from other panels.
  const { targets, sessions, duplicate } = useMemo(() => {
    const targets = roster.rows.filter(({ key }) => selected.has(key));
    const sessions = new Map<string, string>();
    let duplicate: string | undefined;
    for (const { pane, label } of targets) {
      if (!pane.sessionId) continue;
      const key = scopedSessionKey(pane.hostId, pane.sessionId);
      const first = sessions.get(key);
      if (first !== undefined) {
        duplicate = t("missions.talk.duplicateSession", { first, second: label });
        break;
      }
      sessions.set(key, label);
    }
    return { targets, sessions, duplicate };
  }, [roster, selected, t]);
  const pendingTarget = () => {
    for (const [key, label] of sessions) if (isDraftSendPending(key)) return label;
    return null;
  };
  const pending = useSyncExternalStore(subscribeDraftSends, pendingTarget, () => null);
  const updating = targets.find(({ key }) => screens.get(key)?.update === "updating");
  const targetError = duplicate ?? (pending !== null ? t("missions.talk.sessionPending", { name: pending })
    : updating ? t("missions.talk.waitForScreen", { name: updating.label }) : null);
  // Undo and trailing whitespace can restore the same terminal input after an edit.
  const retrying = !draft.error && draft.data === receiptData;
  const needsRecipient = !busy && !changed && !targets.length && !draft.error &&
    (members.length > 0 || (retrying && counts.check > 0));
  const canReceive = ({ pane, key }: Recipient) => !!controller && canWrite(pane) && screens.has(key);
  const canPick = needsRecipient && roster.rows.some(canReceive);
  const recipientHintId = useId();
  const pausedTargets = targets.filter(({ key }) => paused.has(key));
  const reviewing = pausedTargets.length > 0;
  const reviewId = useId();
  const repeatId = useId();
  const alreadySent = useMemo(() => retrying && sentInputs.size
    ? targets.filter(({ pane }) => sentInputs.has(fleetRecipientKey(pane, "input")))
    : [], [retrying, targets, sentInputs]);
  // A missing or read-only recipient must never redirect a delivery check to an unrelated terminal.
  const needsReview = needsRecipient && retrying && counts.check > 0;
  const reviewCards = needsReview ? roster.rows.filter(({ key }) =>
    deliveries.get(key)?.receipt.state === "check" && screens.has(key)) : [];
  const unconfirmedTarget = reviewCards.find(row => canReceive(row) && !sentInputs.has(fleetRecipientKey(row.pane, "input")));
  const reviewTarget = unconfirmedTarget ?? reviewCards.find(canReceive) ?? reviewCards[0];
  const reviewHint = unconfirmedTarget ? "missions.talk.checkBeforeRetry"
    : reviewTarget && canReceive(reviewTarget) ? "missions.talk.checkRepeat" : "missions.talk.checkOutputOnly";
  const reviewCardId = reviewTarget && deliveries.get(reviewTarget.key)?.id;
  const reviewReceipt = needsReview && !reviewTarget;
  const sendDescription = [editNotice && draftUpdatedId, draftError && draftErrorId, remaining && remainingId,
    targetError && targetErrorId, reviewing && reviewId,
    alreadySent.length > 0 && repeatId, (needsRecipient || changed || !members.length) && recipientHintId]
    .filter(Boolean).join(" ") || undefined;
  const resumeTargets = () => {
    setPaused(old => {
      const next = new Map(old);
      for (const { key } of pausedTargets) next.delete(key);
      return next;
    });
    input.current?.focus();
  };
  useLayoutEffect(() => {
    if ([...paused.keys()].some(key => !screens.has(key))) {
      setPaused(new Map([...paused].filter(([key]) => screens.has(key))));
    }
  }, [paused, screens]);
  const valid = !!controller && targets.length === selected.size && targets.every(({ pane, key }) =>
    canWrite(pane) && screens.has(key) && selected.get(key)?.());
  useLayoutEffect(() => {
    if (selected.size && !valid) {
      setSelected(new Map());
      setChanged(true);
    }
  }, [selected, valid]);

  function editorMatchesDraft(action: "undo" | "send" | "select") {
    const field = input.current;
    const snapshot = session.getState();
    if (!field || snapshot.text !== text || snapshot.receipts.some(row => row.state === "pending")) return false;
    // Native edits such as setRangeText can change the visible message without firing input.
    if (field.value === text) return true;
    setEditNotice(action === "undo" ? "missions.talk.undoSkipped" : action === "send" ? "missions.talk.draftUpdated" : null);
    session.setState({ text: normalizeDraftField(field), lastQuote: null });
    field.focus();
    return false;
  }

  function selectDraftError() {
    const field = input.current;
    if (!field || !editorMatchesDraft("select")) return;
    field.focus();
    if (draft.error === "summary.draftControlChars") {
      field.setSelectionRange(draft.start, draft.end);
    } else if (draft.error === "summary.draftTooLong") {
      field.setSelectionRange(overflowStart(text), text.trimEnd().length, "backward");
    }
  }

  function undoQuote() {
    if (!lastQuote || !canUndoQuote || session.getState().lastQuote !== lastQuote || !editorMatchesDraft("undo")) return;
    quoteCaret.current = lastQuote.original;
    session.setState({ text: lastQuote.original.value, lastQuote: null });
  }

  async function send() {
    if (!controller || !editorMatchesDraft("send") || draft.error || !targets.length || !valid ||
        reviewing || updating || duplicate || pendingTarget() !== null) return;
    const modal = useWorkbenchStore.getState().modal;
    const attempts = targets.map(({ pane, label, key }) => {
      const screen = screens.get(key);
      const guard = selected.get(key);
      const sameRecipient = () => {
        const state = useWorkbenchStore.getState();
        const live = state.panes[pane.leafId];
        return mounted.current && state.modal === modal && !!live && canWrite(live) &&
          fleetRecipientKey(live) === key && latest.current.byKey.has(key);
      };
      const current = () => sameRecipient() && guard?.() === true;
      return { key, label, pane, screen, current, sameRecipient };
    });
    // Don't start a partial broadcast if the selection is already stale.
    for (const { current, screen, pane } of attempts) {
      const seq = controller.draftOutputSeq(pane.viewId);
      if (current() && screen) {
        if (screen.seq === seq) continue;
        // Rendering started after the last tick. Never queue a send for later.
        if (seq == null && controller.agentScreenUpdating(pane.viewId)) {
          refreshNow.current?.();
          return;
        }
      }
      setSelected(new Map());
      setChanged(true);
      return;
    }
    // Each successful write advances the input revision. Consume these guards once.
    setEditNotice(null);
    setSelected(new Map());
    session.setState(previous => {
      // Retrying the same terminal input replaces only the selected recipients.
      const rows = new Map<string, Receipt>();
      if (previous.receiptData === draft.data) {
        for (const row of previous.receipts) rows.set(row.key, row);
      }
      for (const { key, label, pane } of attempts) {
        rows.set(key, {
          key, inputKey: fleetRecipientKey(pane, "input"), label, state: "pending",
          hasConfirmedWrite: rows.get(key)?.hasConfirmedWrite ?? false,
        });
      }
      return { receipts: [...rows.values()], receiptData: direct ? null : draft.data, lastQuote: null };
    });
    await Promise.all(attempts.map(async ({ pane, key, screen, current, sameRecipient }) => {
      let detail: string | undefined;
      const onlyOurWrite = direct?.key === key ? controller.draftInputGuard(pane.viewId, 1) : undefined;
      try {
        if (!screen || !current()) throw new Error(t("summary.stale"));
        await controller.sendDraft(pane.leafId, text, current, screen.seq);
      } catch (error) {
        detail = (error instanceof Error && error.message) || t("summary.sendUnknown");
      }
      session.setState(previous => {
        const receipts = previous.receipts.map((row): Receipt => row.key === key
          ? { ...row, state: detail ? "check" : "sent", detail, hasConfirmedWrite: row.hasConfirmedWrite || !detail } : row);
        if (receipts.every(row => row.state === "sent")) {
          return previous.text === text
            ? { receipts, text: "", savedSelection: undefined, receiptData: null }
            : { receipts, receiptData: null };
        }
        return { receipts };
      });
      // A direct conversation can continue after a confirmed write. Broadcasts,
      // lost acknowledgements and intervening input always require a new selection.
      if (!detail && onlyOurWrite && sameRecipient() && onlyOurWrite()) {
        setSelected(new Map([[key, controller.draftInputGuard(pane.viewId)]]));
      }
    }));
  }

  // Cards keep the screen they display, but actions must use the latest draft,
  // selection and terminal destination even when a card skips a render.
  const actions = useMemo<CardActions>(() => ({
    open(key) {
      latest.current.byKey.get(key)?.open();
    },
    markRead(key, screen, outputId) {
      const pane = latest.current.byKey.get(key)?.pane;
      const live = pane && useWorkbenchStore.getState().panes[pane.leafId];
      if (!controller || !mounted.current || document.hidden || held.current.has(key) ||
          !live?.sessionId || live.phase !== "live" || live.reconnecting || fleetRecipientKey(live) !== key) return false;
      // A session may receive more output between the last display tick and the click.
      if (controller.draftOutputSeq(live.viewId) !== screen.seq ||
          sessionOutputRevision(live.sessionId, live.hostId) !== screen.revision) {
        refreshNow.current?.();
        return false;
      }
      const session = activitySessionKey(live.hostId, live.sessionId);
      if (!useTerminalActivity.getState().unread.has(session)) return false;
      const advance = advanceAfterRead.current;
      markSessionsRead([session]);
      if (!advance?.(key)) document.getElementById(outputId)?.focus({ preventScroll: true });
      return true;
    },
    pick(key, checked) {
      const pane = latest.current.byKey.get(key)?.pane;
      if (!controller || !pane || !canWrite(pane)) return;
      const guard = checked ? controller.draftInputGuard(pane.viewId) : undefined;
      setChanged(false);
      setSelected(current => {
        const next = new Map(current);
        if (guard) next.set(key, guard);
        else next.delete(key);
        return next;
      });
    },
    hold(key, value) {
      setPaused(current => {
        const next = new Map(current);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      });
    },
    quote(excerpt) {
      const field = input.current;
      if (!field || field.readOnly || session.getState().receipts.some(row => row.state === "pending")) return;
      // Append when no position was recorded. Never replace selected instructions with an excerpt.
      const draftText = normalizeDraftField(field);
      const at = editorVisited.current ? field.selectionEnd : draftText.length;
      const before = draftText.slice(0, at);
      const after = draftText.slice(at);
      const inserted = (/\S$/.test(before) ? " " : "") + singleLine(excerpt) + (/^\S/.test(after) ? " " : "");
      const value = before + inserted + after;
      const offset = before.length + inserted.length;
      const start = editorVisited.current ? field.selectionStart : at;
      const original: DraftPosition = {
        value: draftText, selection: [start, at, field.selectionDirection],
      };
      quoteCaret.current = { value, selection: [offset, offset] };
      setEditNotice(null);
      session.setState({ text: value, lastQuote: { result: value, original } });
    },
  }), [controller, session]);
  const cards = useMemo(() => roster.rows.map(({ key, pane, label, activity, activityKey, estimated }, index) => {
    const delivery = deliveries.get(key);
    const current = screens.get(key);
    const frozen = paused.get(key);
    const writable = canWrite(pane);
    return <TalkCard key={key} recipient={key} leafId={pane.leafId} writable={writable}
      blocked={writable ? undefined : recipientBlock(pane, label, t)}
      session={activityKey}
      label={label} activity={activity} estimated={estimated}
      prefix={prefix} outputId={outputId(index)} screen={frozen?.screen ?? current} update={current?.update}
      paused={frozen?.mode} picked={selected.has(key)} busy={busy} connected={!!controller}
      deliveryId={delivery?.id} deliveryState={delivery?.receipt.state} actions={actions} />;
  }), [roster, deliveries, screens, paused, prefix, outputId, selected, busy, controller, actions, t]);

  return <div className="fleet-talk" data-direct={!!direct || undefined} onKeyDown={event => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    if (event.target instanceof HTMLElement && event.target.matches(".fleet-talk-grid pre, .fleet-talk-change-nav button, .fleet-talk-jumps button") &&
      changeNavigation.current?.move(event.key === "ArrowUp" ? -1 : 1)) event.preventDefault();
  }}>
    <div className="fleet-talk-intro">
      <p>{t(direct ? "missions.talk.directHint" : "missions.talk.hint")}</p>
      {!direct && <RecipientFinder session={session} members={roster.rows} grid={grid} search={search} advanceAfterRead={advanceAfterRead} />}
    </div>
    <div className="fleet-talk-grid" ref={grid} onFocus={event => {
      if (event.target.tagName === "PRE") changeNavigation.current?.focus(event.target);
    }} onKeyDown={event => {
      if (event.key !== "Escape" || !search.current || event.defaultPrevented || event.nativeEvent.isComposing ||
        event.nativeEvent.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault();
      if (!event.repeat) search.current.focus();
    }}>{cards}</div>
    {!direct && <PausedScreens members={roster.rows} updates={pausedUpdates}
      outputId={outputId} input={input} navigation={changeNavigation} />}
    {!members.length && <p id={changed || needsRecipient ? undefined : recipientHintId}>
      {t(direct ? "missions.talk.gone" : "missions.agents.empty")}
    </p>}
    {changed && <p id={recipientHintId} role="alert">{t("missions.talk.changed")}</p>}
    {reviewing && <div className="fleet-talk-review">
      <p id={reviewId} role="status">{t("missions.talk.reviewing", { names: pausedTargets.map(m => m.label).join(" / ") })}</p>
      <button type="button" onClick={resumeTargets} aria-describedby={reviewId}>
        {t("missions.talk.resumeSelected", { count: pausedTargets.length })}
      </button>
    </div>}
    {!direct && !!targets.length && <div className="fleet-talk-recipients" role="group" aria-label={t("missions.talk.to")}>
      <strong>{t("missions.talk.to")} ({targets.length})</strong>
      <div className="fleet-talk-picks">
        {targets.map(({ key, label }) => {
          return <button key={key} type="button" aria-label={t("missions.talk.removeRecipient", { name: label })}
            title={label} onClick={event => {
              if (event.detail > 1) return;
              const button = event.currentTarget;
              const neighbour = button.nextElementSibling ?? button.previousElementSibling;
              // Keep each remaining recipient's original input guard.
              setSelected(current => {
                const next = new Map(current);
                next.delete(key);
                return next;
              });
              (neighbour instanceof HTMLButtonElement ? neighbour : input.current)?.focus();
            }}>
            <bdi>{label}</bdi><span aria-hidden="true">×</span>
          </button>;
        })}
      </div>
      {targets.length > 1 && <button type="button" className="link" onClick={() => {
        setSelected(new Map());
        input.current?.focus();
      }}>{t("missions.talk.clearRecipients")}</button>}
    </div>}
    {needsRecipient && <div className="fleet-talk-pick-hint">
      <p role="status" id={recipientHintId}>
        {reviewTarget ? t(reviewHint, { name: reviewTarget.label })
          : reviewReceipt ? t("missions.talk.checkReceipt")
          : t(canPick ? "missions.talk.chooseRecipient" : "missions.talk.noRecipient")}
      </p>
      {(canPick || needsReview) && <button type="button" className="link" aria-describedby={recipientHintId}
        aria-controls={reviewReceipt ? receiptId : reviewCardId}
        aria-label={reviewTarget ? t("missions.talk.findCardFor", { name: reviewTarget.label }) : undefined}
        onClick={() => {
          if (reviewReceipt) {
            firstDelivery.current?.focus();
            return;
          }
          const card = reviewCardId ? document.getElementById(reviewCardId) : grid.current;
          const box = card?.querySelector<HTMLInputElement>('input[type="checkbox"]:not(:disabled)');
          (box ?? card?.querySelector("pre"))?.focus();
        }}>
        {reviewReceipt ? t("missions.talk.reviewDelivery", { count: counts.check }) + " ↓" : t("missions.talk.findCard") + " ↑"}
      </button>}
    </div>}
    {targetError && <p id={targetErrorId} role="status">{targetError}</p>}
    {alreadySent.length > 0 && <div className="fleet-talk-retry">
      <p id={repeatId} role="status" className="fleet-talk-repeat">
        {t("missions.talk.repeatWarning", { names: alreadySent.map(row => row.label).join(" / ") })}
      </p>
      <button type="button" aria-describedby={repeatId} onClick={() => {
        setSelected(current => {
          const next = new Map(current);
          for (const { key } of alreadySent) next.delete(key);
          return next;
        });
        input.current?.focus();
      }}>{t("missions.talk.excludeSent", { count: alreadySent.length })}</button>
    </div>}
    <div className="fleet-talk-send">
      <textarea rows={2} ref={input} readOnly={busy} aria-label={t("missions.talk.write")}
        onFocus={() => { editorVisited.current = true; }}
        onKeyDown={event => {
          if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey) || event.shiftKey ||
            event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (!event.repeat) void send();
        }}
        aria-invalid={draftError ? true : undefined} aria-describedby={sendDescription}
        placeholder={t("missions.talk.write")} onChange={event => {
          if (busy) {
            event.currentTarget.value = text;
            return;
          }
          setEditNotice(null);
          const value = normalizeDraftField(event.currentTarget);
          if (value !== text || lastQuote) session.setState({ text: value, lastQuote: null });
        }} />
      <button className="primary" type="button" disabled={busy || !valid || reviewing || !targets.length || !!draft.error || !!targetError}
        aria-describedby={sendDescription}
        title={t("missions.talk.shortcut")} aria-keyshortcuts="Control+Enter Meta+Enter"
        onClick={e => { if (e.detail <= 1) void send(); }}>
        {busy ? t("missions.talk.pending") : direct || !targets.length
          ? t("missions.talk.sendDirect") : t("missions.talk.send", { count: targets.length })}
      </button>
    </div>
    {(canUndoQuote || remaining || (draftError && !busy)) && <div className="fleet-talk-draft-tools">
      {canUndoQuote && <button type="button" className="link" onClick={undoQuote}>
        {t("missions.talk.undoQuote")}
      </button>}
      {draftError && !busy && <button type="button" className="link" aria-describedby={draftErrorId} onClick={selectDraftError}>
        {t(draft.error === "summary.draftTooLong" ? "missions.talk.selectOverflow" : "missions.talk.selectControl")}
      </button>}
      {remaining && <small id={remainingId}>{remaining}</small>}
    </div>}
    {editNotice && <p id={draftUpdatedId} role="status">{t(editNotice)}</p>}
    {draftError && <p id={draftErrorId} role="status" className="mission-area-error">{draftError}</p>}
    <div role="status">
      {counts.total > 1 && <p className="fleet-talk-summary" data-check={counts.check > 0 || undefined}>
        {t("missions.talk.deliverySummary", counts)}
        {dismissed > 0 && " · " + t("missions.talk.dismissedCount", { count: dismissed })}
      </p>}
      {results.map(({ receipt: row, id, currentLabel: name }, index) => {
        const first = index === 0 && (row.state === "check" || row.state === "pending");
        const alert = row.state === "check" || row.state === "dismissed";
        return <p key={row.key} data-receipt={row.state} id={first ? receiptId : undefined}
          ref={first ? firstDelivery : undefined} tabIndex={first ? -1 : undefined}>
          <b>{t(`missions.talk.${row.state}`)}</b> · <bdi>{name ?? row.label}</bdi>{row.detail && " — " + row.detail}
          {alert && sentInputs.has(row.inputKey) && <strong> · {t("missions.talk.confirmedWrite")}</strong>}
          {alert && (name === undefined
            ? <span className="muted"> · {t("missions.talk.cardUnavailable")}</span>
            : <button type="button" className="link" aria-controls={id}
                aria-label={t("missions.talk.findCardFor", { name })} onClick={() => {
                  const card = document.getElementById(id);
                  card?.querySelector("pre")?.focus({ preventScroll: true });
                  card?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                }}>{t("missions.talk.findCard")} ↑</button>)}
          {alert && <DeliveryAlertToggle channel={session} receipt={row} name={name ?? row.label} />}
        </p>;
      })}
    </div>
  </div>;
}
