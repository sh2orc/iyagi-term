import { memo, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { ControllerContext } from "../../app/controllerContext";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import type { TerminalLink } from "../../generated/TerminalLink";
import type { TerminalLinkMode } from "../../generated/TerminalLinkMode";
import type { TerminalLinkRequest } from "../../generated/TerminalLinkRequest";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { terminalLinksCatalog } from "../../i18n/terminalLinksCatalog";
import type { PaneMeta } from "../../store/workbenchStore";
import { relativeTimeText } from "../agentSessions/types";
import { automationReasonText } from "../automation/automationSpec";
import { normalizeHostId } from "../bridge/hostKeys";
import { RpcClientError } from "../daemon/client";
import { utf8ByteLength } from "../schedule/scheduleText";
import type { SessionController } from "../terminal/sessionController";
import { createVisibleTicker } from "../visibleTicker";
import { canWrite } from "./FleetTalk";
import "./terminalLinks.css";

registerCatalog("terminalLinks", terminalLinksCatalog);

const MODES: readonly TerminalLinkMode[] = ["raw", "summary", "next"];
/** Same as `limits::NOTE_MAX_BYTES` in the daemon. */
const NOTE_MAX_BYTES = 1_200;
const OWN_REASONS = ["no-answer", "ai-error", "ai-auth", "ai-not-configured", "ai-call-limit", "ai-done", "max-fires"];
const OWN_ERRORS = ["session-gone", "link-exists", "link-limit", "link-gone"];
const everyTwoSeconds = createVisibleTicker(2_000);

type Terminal = { key: string; host: string; session: string; label: string; agent: boolean; writable: boolean };
type HostLinks = TerminalLink[] | "unsupported";

const terminalKey = (host: string, session: string) => JSON.stringify([host, session]);

export const TerminalLinks = memo(function TerminalLinks({ roster, panes }: {
  roster: readonly { item: { leafId: string }; slot: string; name: string | null; title: string }[];
  panes: Readonly<Record<string, PaneMeta>>;
}) {
  const { t } = useI18n();
  const controller = useContext(ControllerContext);
  const [lists, setLists] = useState<Record<string, HostLinks>>({});
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLElement>(null);
  // A slow list must not undo the newer answer of a button press.
  const order = useRef({ asked: 0, shown: 0 });
  const terminals = useMemo(() => roster.flatMap<Terminal>(({ item, slot, name, title }) => {
    const pane = panes[item.leafId];
    if (!pane?.sessionId || pane.phase !== "live") return [];
    const host = normalizeHostId(pane.hostId);
    return [{
      key: terminalKey(host, pane.sessionId), host, session: pane.sessionId, agent: !!pane.agent, writable: canWrite(pane),
      label: [`#${slot}`, name, title].filter(Boolean).join(" · "),
    }];
  }), [roster, panes]);
  const hosts = [...new Set(terminals.map(row => row.host))].sort().join("\n");

  async function call(host: string, request: TerminalLinkRequest) {
    const client = controller?.paletteClient(host);
    if (!client?.terminalLink) return;
    const id = ++order.current.asked;
    let next: HostLinks;
    try {
      next = (await client.terminalLink(request)).links;
    } catch (cause) {
      if (!(cause instanceof RpcClientError) || !unknownMethod(cause)) throw cause;
      next = "unsupported";
    }
    if (id < order.current.shown) return;
    order.current.shown = id;
    setLists(old => JSON.stringify(old[host]) === JSON.stringify(next) ? old : { ...old, [host]: next });
  }
  const latestCall = useRef(call);
  latestCall.current = call;
  useEffect(() => {
    // A failed refresh keeps the last list; the next one is two seconds away.
    const refresh = () => { for (const host of hosts ? hosts.split("\n") : []) void latestCall.current(host, { action: "list" }).catch(() => {}); };
    refresh();
    return everyTwoSeconds(refresh);
  }, [hosts, controller]);

  async function run(host: string, request: TerminalLinkRequest) {
    setError(null);
    try {
      await call(host, request);
      return true;
    } catch (cause) {
      const code = cause instanceof RpcClientError ? cause.details?.reason_code : undefined;
      setError(code && OWN_ERRORS.includes(code) ? t(`links.error.${code}`)
        : t("links.error.failed", { message: cause instanceof Error ? cause.message : String(cause) }));
      return false;
    }
  }

  const shown = Object.entries(lists).flatMap(([host, links]) => links === "unsupported" ? [] : links.map(link => ({ host, link })));
  const unsupported = Object.values(lists).includes("unsupported");
  const usable = terminals.filter(row => Array.isArray(lists[row.host]));
  if (!controller || !Object.keys(lists).length) return null;
  const name = (host: string, session: string) =>
    terminals.find(row => row.key === terminalKey(host, session))?.label ?? t("links.closed");
  return <section ref={box} className="terminal-links" tabIndex={-1} aria-label={t("links.title")}>
    <header>
      <strong>{t("links.title")}{!!shown.length && ` ${shown.length}`}</strong>
      <span>{t("links.hint")}</span>
      {!!usable.length && <button type="button" aria-expanded={adding} onClick={() => { setAdding(!adding); setError(null); }}>
        {t(adding ? "links.cancel" : "links.add")}
      </button>}
    </header>
    {unsupported && <p role="note">{t("links.unsupported")}</p>}
    {!!shown.length && <ul>
      {shown.map(({ host, link }) => <LinkRow key={link.link_id} link={link}
        source={name(host, link.spec.source)} target={name(host, link.spec.target)}
        onAction={async action => {
          if (await run(host, { action, link_id: link.link_id }) && action === "delete") box.current?.focus();
        }} />)}
    </ul>}
    {adding && <LinkForm terminals={usable} controller={controller} onCreate={async (host, request) => {
      if (!await run(host, request)) return;
      setAdding(false);
      box.current?.focus();
    }} />}
    {error && <p role="alert">{error}</p>}
  </section>;
});

function unknownMethod({ code, message }: RpcClientError) {
  return (code as string) === "METHOD_NOT_FOUND" || (code === "INVALID_ARGUMENT" && message.startsWith("unknown method"));
}

function LinkRow({ link, source, target, onAction }: {
  link: TerminalLink; source: string; target: string;
  onAction: (action: "send" | "pause" | "resume" | "delete") => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const { spec, status, reason } = link;
  const live = status !== "paused" && status !== "ended";
  const why = reason && (OWN_REASONS.includes(reason) ? t(`links.reason.${reason}`) : automationReasonText(reason, t));
  const pair = t("links.pair", { source, target });
  const button = (action: "send" | "pause" | "resume" | "delete") => <button type="button" disabled={busy}
    aria-label={`${t(`links.${action}`)} · ${pair}`}
    onClick={() => { setBusy(true); void onAction(action).finally(() => setBusy(false)); }}>{t(`links.${action}`)}</button>;
  return <li data-status={status}>
    <div className="terminal-link-pair" aria-label={pair} role="group">
      <bdi title={source}>{source}</bdi><span aria-hidden="true">→</span><bdi title={target}>{target}</bdi>
    </div>
    <div className="terminal-link-state">
      <b role="status">{t(`links.${status}`)}{why && ` · ${why}`}</b>
      <span>{[
        t(`links.mode.${spec.mode}`), spec.mode !== "raw" && spec.llm?.model,
        t("links.count", { sent: link.sent, max: spec.max_sends }),
        link.last_sent_at_ms && t("links.last", { time: relativeTimeText(new Date(link.last_sent_at_ms).toISOString()) }),
      ].filter(Boolean).join(" · ")}</span>
      {link.detail && <small dir="auto">{link.detail}</small>}
      {link.last_text && <details><summary>{t("links.lastText")}</summary><pre dir="auto">{link.last_text}</pre></details>}
    </div>
    <div className="terminal-link-actions">
      {live && button("send")}{button(live ? "pause" : "resume")}{button("delete")}
    </div>
  </li>;
}

function LinkForm({ terminals, controller, onCreate }: {
  terminals: readonly Terminal[]; controller: SessionController;
  onCreate: (host: string, request: TerminalLinkRequest) => Promise<void>;
}) {
  const { t, language } = useI18n();
  const id = useId();
  const first = useRef<HTMLSelectElement>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [mode, setMode] = useState<TerminalLinkMode>("raw");
  const [note, setNote] = useState("");
  const [max, setMax] = useState(10);
  const [sendLast, setSendLast] = useState(true);
  const [submit, setSubmit] = useState(true);
  const [llms, setLlms] = useState<readonly AutomationAiConfig[] | "failed" | null>(null);
  const [url, setUrl] = useState("");
  const [model, setModel] = useState("");
  const [models, setModels] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => first.current?.focus(), []);
  // A chosen terminal that closed is never replaced by another one.
  const source = terminals.find(row => row.key === from);
  const targets = terminals.filter(row => row.writable && row.key !== from && (!source || row.host === source.host));
  const target = targets.find(row => row.key === to);
  const host = source?.host ?? terminals[0]?.host;
  const asksLlm = mode !== "raw";

  useEffect(() => {
    const client = asksLlm && host ? controller.paletteClient(host) : undefined;
    if (!client) return;
    let alive = true;
    setLlms(null);
    client.automationAiGet().then(({ config, endpoints }) => {
      if (!alive) return;
      const saved = endpoints ?? (config ? [config] : []);
      setLlms(saved);
      const pick = saved.find(row => row.base_url === config?.base_url) ?? saved[0];
      setUrl(pick?.base_url ?? "");
      setModel(pick?.model ?? "");
    }, () => { if (alive) setLlms("failed"); });
    return () => { alive = false; };
  }, [asksLlm, host, controller]);
  useEffect(() => {
    const client = asksLlm && url && host ? controller.paletteClient(host) : undefined;
    let alive = true;
    setModels([]);
    // Suggestions only: the model name can always be typed.
    void client?.automationAiModels({ base_url: url }).then(list => { if (alive) setModels(list.models); }, () => {});
    return () => { alive = false; };
  }, [asksLlm, url, host, controller]);

  const noteLong = utf8ByteLength(note.trim()) > NOTE_MAX_BYTES;
  const hasLlm = Array.isArray(llms) && llms.length > 0;
  function create(event: FormEvent) {
    event.preventDefault();
    if (busy || !source || !target || noteLong || (asksLlm && !(hasLlm && url && model.trim()))) return;
    setBusy(true);
    void onCreate(source.host, {
      action: "create", send_last: sendLast,
      spec: {
        source: source.session, target: target.session, mode, max_sends: max, submit, language,
        note: note.replace(/[^\P{Cc}\n]/gu, " ").trim(),
        ...(asksLlm && { llm: { base_url: url, model: model.trim() } }),
      },
    }).finally(() => setBusy(false));
  }
  const options = (rows: readonly Terminal[]) => <>
    <option value="" disabled>{t("links.pick")}</option>
    {rows.map(row => <option key={row.key} value={row.key}>{row.label}</option>)}
  </>;
  return <form onSubmit={create}>
    <div className="terminal-link-ends">
      <label>{t("links.source")}
        <select ref={first} required value={source?.key ?? ""} onChange={event => setFrom(event.currentTarget.value)}>
          {options(terminals)}
        </select>
      </label>
      <span aria-hidden="true">→</span>
      <label>{t("links.target")}
        <select required value={target?.key ?? ""} onChange={event => setTo(event.currentTarget.value)}>
          {options(targets)}
        </select>
      </label>
    </div>
    {!targets.length && <p role="note">{t("links.noTarget")}</p>}
    <fieldset>
      <legend>{t("links.mode")}</legend>
      {MODES.map(value => <label key={value}>
        <input type="radio" name={id} checked={mode === value} onChange={() => setMode(value)} />
        <span><b>{t(`links.mode.${value}`)}</b><small>{t(`links.mode.${value}.hint`)}</small></span>
      </label>)}
    </fieldset>
    {asksLlm && (llms === "failed" ? <p role="alert">{t("links.llmFailed")}</p>
      : llms && !llms.length ? <p role="note">{t("links.noLlm")}</p>
      : hasLlm && <div className="terminal-link-ends">
        <label>{t("links.llm")}
          <select value={url} onChange={event => {
            const next = event.currentTarget.value;
            setUrl(next);
            setModel(llms.find(row => row.base_url === next)?.model ?? "");
          }}>
            {llms.map(row => <option key={row.base_url} value={row.base_url}>{row.label || row.base_url}</option>)}
          </select>
        </label>
        <label>{t("links.model")}
          <input required list={id + "models"} maxLength={200} value={model} onChange={event => setModel(event.currentTarget.value)} />
          <datalist id={id + "models"}>{models.map(name => <option key={name} value={name} />)}</datalist>
        </label>
      </div>)}
    <label>{t(`links.note.${mode}`)}
      <textarea rows={2} value={note} placeholder={t(`links.note.${mode}.example`)} aria-invalid={noteLong || undefined}
        aria-describedby={noteLong ? id + "long" : undefined} onChange={event => setNote(event.currentTarget.value)} />
    </label>
    {noteLong && <p role="alert" id={id + "long"}>{t("links.noteLong")}</p>}
    <div className="terminal-link-options">
      <label><input type="checkbox" checked={sendLast} onChange={event => setSendLast(event.currentTarget.checked)} />{t("links.sendLast")}</label>
      <label><input type="checkbox" checked={submit} onChange={event => setSubmit(event.currentTarget.checked)} />{t("links.submit")}</label>
      <label>{t("links.max")}
        <input type="number" required min={1} max={100} value={Number.isNaN(max) ? "" : max} onChange={event => setMax(event.currentTarget.valueAsNumber)} />
      </label>
      <button type="submit" className="primary" disabled={busy || noteLong || (asksLlm && !hasLlm)}>{t(busy ? "links.creating" : "links.create")}</button>
    </div>
    {asksLlm && <small>{t("links.privacy")}</small>}
  </form>;
}
