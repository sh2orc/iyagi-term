import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import type { Binding } from "../../generated/Binding";
import type { Role } from "../../generated/Role";
import type { RoleBinding } from "../../generated/RoleBinding";
import type { DaemonClient } from "../daemon/client";
import { useI18n } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionSwarmCatalog } from "../../i18n/missionSwarmCatalog";
import { TeamBindingChecks, canAssignRole } from "./bindingSupport";
import { PER_BINDING_RUNS } from "./bindingWait";
import { CliSignIn } from "./CliSignIn";
import { pickProvider } from "./ProviderTabs";
import { effortLevels, missingCli, probeFailure, probeRoute, type PrepareRoles, type TeamEnvironment } from "./QuickSetup";
import { subscribeBindingEdits } from "./usePendingBinding";
import { canJoin, crewBindings, priorConsent, swarmClis, swarmCrew, swarmPicks, type SwarmCli, type SwarmDraft, type SwarmPick } from "./swarm";
import "./swarm.css";

registerCatalog("missionSwarm", missionSwarmCatalog);

/** The file was found but did not tell its version: neither missing nor known to run. */
const uncheckedCli = ({ route: { detected } }: SwarmCli) => detected.installation !== "verified" && detected.installation !== "not_found";

export interface SwarmState {
  /** CLIs that take part, in the order shown. */
  picks: SwarmPick[];
  lead?: string;
  hint: { message: string; loading: boolean } | null;
}

export interface SwarmPickerProps extends TeamEnvironment {
  client: DaemonClient;
  draft: SwarmDraft;
  last: SwarmDraft | null;
  onDraft: (draft: SwarmDraft) => void;
  onState: (state: SwarmState) => void;
  requireReview: boolean;
  /** The person's own limit; null follows the number of CLIs. */
  parallel: number;
  disabled: boolean;
  prepare: Ref<PrepareRoles | null>;
  onOpenSettings: () => void;
}

export function SwarmPicker({ client, routes, keys, checking, draft, last, onDraft, onState, requireReview, parallel, disabled, prepare, onOpenSettings }: SwarmPickerProps): JSX.Element {
  const { t } = useI18n();
  const titleId = useId(), hintId = useId();
  const [saved, setSaved] = useState<Binding[] | null>(null);
  const [slots, setSlots] = useState<number | null>(null);
  const [consents, setConsents] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<Partial<Record<string, string>>>({});
  const readSaved = useCallback(() => {
    let alive = true;
    // Without the list a new connection is still saved safely, it only asks for consent again.
    void client.bindingList().then(result => { if (alive) setSaved(result.bindings); }, () => { if (alive) setSaved([]); });
    return () => { alive = false; };
  }, [client]);
  useEffect(() => checking ? undefined : readSaved(), [checking, readSaved]);
  useEffect(() => subscribeBindingEdits(readSaved), [readSaved]);
  useEffect(() => {
    let alive = true;
    void client.hostInfo?.().then(({ reservation_placement_v1: host }) => {
      if (alive && host) setSlots(Math.min(host.concurrency ?? Infinity, host.cpu_slot_capacity ?? Infinity));
    }, () => { /* The mission still waits for free slots, only the preview stays general. */ });
    return () => { alive = false; };
  }, [client]);

  const loading = checking || saved === null;
  const clis = swarmClis(routes, keys, saved ?? []);
  const members = loading ? [] : swarmPicks(clis, draft, last);
  const picks = members.map(member => member.pick);
  const lead = draft.picks || draft.lead ? draft.lead : last?.lead;
  const crew = swarmCrew(members.map(member => member.cli), lead, requireReview);
  // A CLI that needs a hand-made connection is only worth a line when nothing else can start.
  const others = clis.filter(cli => uncheckedCli(cli) || cli.status === "login" || cli.status === "key" || (cli.status === "manual" && !clis.some(canJoin)));
  // One consent covers exactly the launch on screen: another version, model or effort asks again.
  const consentKey = (cli: SwarmCli, pick: SwarmPick) =>
    JSON.stringify([cli.key, cli.route.detected.program, cli.route.detected.version, pick.model, pick.effort]);
  const unaccepted = members.filter(({ cli, pick }) => cli.status === "consent" && !priorConsent(cli, pick, saved ?? []));
  const asking = unaccepted.filter(({ cli, pick }) => !consents.has(consentKey(cli, pick)));
  const names = (items: { cli: SwarmCli }[]) => items.map(({ cli }) => cli.name).join(" · ");

  // A failed detection lists no CLI at all and says so itself.
  const missing = clis.length > 0 && clis.every(cli => missingCli(cli.route.detected));
  const hintNone = missing ? "missions.swarm.hintMissing"
    : !others.length || clis.some(canJoin) ? "missions.swarm.hintNone"
    : others.every(uncheckedCli) ? "missions.swarm.hintUnchecked" : "missions.swarm.hintFix";
  const message = loading ? t("missions.swarm.loading")
    : !members.length ? t(hintNone)
    : !crew ? t("missions.swarm.crewMissing")
    : asking.length ? t("missions.swarm.consentNeeded", { names: names(asking) }) : null;
  const state = JSON.stringify({ picks, lead: crew?.lead.key, hint: message && { message, loading } });
  const report = useRef(onState);
  useEffect(() => { report.current = onState; });
  useEffect(() => { report.current(JSON.parse(state) as SwarmState); }, [state]);

  // "Search again" folds away once a CLI is found: go on to what that CLI still needs.
  const root = useRef<HTMLDivElement>(null), searched = useRef(false);
  useLayoutEffect(() => {
    const setup = root.current!.parentElement, at = document.activeElement;
    if (loading) searched.current = !!setup?.contains(at);
    // After a quick search the browser has not let go of the folded button yet.
    else if (searched.current && !missing && (at === document.body || at?.matches(".mission-team-single button"))) focusSwarm(setup);
  }, [loading]);

  const change = (next: SwarmPick[], head = lead) => {
    setFailures({});
    onDraft({ picks: next, lead: head });
  };
  const toggle = (cli: SwarmCli, on: boolean) => change(on
    ? clis.flatMap(item => item === cli ? [cli.start] : picks.filter(pick => pick.key === item.key))
    : picks.filter(pick => pick.key !== cli.key));
  const adjust = (key: string, patch: Partial<SwarmPick>) =>
    change(picks.map(pick => pick.key === key ? { ...pick, ...patch } : pick));

  /** Save or reuse one connection per CLI and check it, all at once: five CLIs take as long as the slowest. */
  const resolve: PrepareRoles = async onResolved => {
    if (!crew) return null;
    setFailures({});
    const roles = new Map<SwarmCli, Role[]>();
    const assign = (role: Role, cli?: SwarmCli) => { if (cli) roles.set(cli, [...(roles.get(cli) ?? []), role]); };
    assign("lead", crew.lead);
    for (const cli of crew.builders) assign("builder", cli);
    assign("reviewer", crew.reviewer);
    assign("integrator", crew.integrator);
    const { bindings } = await client.bindingList();
    const ready = new Map<SwarmCli, Binding>();
    const failed: Partial<Record<string, string>> = {};
    await Promise.all(members.map(async ({ cli, pick }) => {
      const consented = cli.status === "consent" ? priorConsent(cli, pick, saved ?? []) : undefined;
      let reason = "";
      const probe = await probeRoute(client, cli.route, pick.model, cli.status === "consent" ? cli.route.detected.version : null, pick.effort || null, {
        checks: new TeamBindingChecks(bindings),
        reuse: consented ? { consented, changed: setSaved } : undefined,
        report: (_tone, detail) => { reason = probeFailure(t, detail) ?? reason; },
      });
      const binding = probe?.binding;
      if (!binding) failed[cli.key] = reason || t("missions.swarm.changed");
      else if (!roles.get(cli)?.every(role => canAssignRole(binding, role))) failed[cli.key] = t("missions.swarm.roleBlocked");
      else ready.set(cli, binding);
    }));
    if (Object.keys(failed).length) {
      setFailures(failed);
      return null;
    }
    ready.forEach(binding => onResolved?.(binding));
    return crewBindings(crew, cli => ready.get(cli)!.id) satisfies RoleBinding[];
  };
  useImperativeHandle(prepare, () => message ? null : resolve);

  const running = Math.min(parallel, PER_BINDING_RUNS * members.length, slots ?? Infinity);
  return <div ref={root} className="swarm" role="group" aria-labelledby={titleId} aria-describedby={hintId} data-testid="swarm-picker" aria-busy={loading}>
    <strong id={titleId}>{t("missions.swarm.title")}</strong>
    <p id={hintId} className="muted" role="status">{t(loading ? "missions.swarm.loading" : !members.length ? hintNone
      : members.length === 1 ? "missions.swarm.hintOne" : "missions.swarm.hint")}</p>
    <div className="swarm-clis">
      {clis.filter(canJoin).map(cli => {
        const pick = picks.find(item => item.key === cli.key);
        const levels = pick ? effortLevels(cli.route, pick.model) : [];
        const failure = failures[cli.key];
        // Without this a CLI that did not join by itself looks as if the person had turned it off.
        const offReason = loading || pick ? null
          : cli.status === "consent" && !priorConsent(cli, cli.start, saved ?? []) ? "missions.swarm.offConsent"
          : cli.joins ? null
          : cli.route.keyStore ? `missions.quickSetup.${cli.route.keyStore}Key.unknown` as const : "missions.quickSetup.login.unknown";
        return <div key={cli.key} className="swarm-cli" data-llm={cli.key} data-on={!!pick || undefined} data-failed={!!failure || undefined}>
          <div className="swarm-cli-head">
            <label className="swarm-cli-name">
              <input type="checkbox" checked={!!pick} disabled={disabled || loading} data-testid={`swarm-${cli.key}`}
                aria-describedby={failure ? `${hintId}-${cli.key}` : undefined}
                onChange={event => toggle(cli, event.target.checked)} />
              <span>{cli.name}</span>
              {!pick && <small className="muted">{cli.start.model}</small>}
              {offReason && <small className="muted">{t(offReason)}</small>}
            </label>
            {levels.length > 0 && pick && <select value={pick.effort} disabled={disabled} aria-label={t("missions.swarm.effort", { name: cli.name })}
              onChange={event => adjust(cli.key, { effort: event.target.value })}>
              <option value="">{t("missions.swarm.effortDefault")}</option>
              {levels.map(level => <option key={level} value={level}>{level}</option>)}
            </select>}
          </div>
          {pick && <select value={pick.model} disabled={disabled} aria-label={t("missions.swarm.model", { name: cli.name })}
            onChange={event => adjust(cli.key, { model: event.target.value, effort: "" })}>
            {cli.models.map(model => <option key={model} value={model}>{model}</option>)}
          </select>}
          {failure && <p id={`${hintId}-${cli.key}`} role="alert" className="swarm-cli-failure">
            {[t("missions.swarm.failed", { name: cli.name }), failure, members.length > 1 && t("missions.swarm.failedHint")].filter(Boolean).join(" ")}
          </p>}
        </div>;
      })}
    </div>
    {unaccepted.length > 0 && <label className="mission-create-check swarm-consent">
      <input type="checkbox" checked={!asking.length} disabled={disabled} data-testid="swarm-consent"
        onChange={event => setConsents(event.target.checked
          ? new Set(unaccepted.map(({ cli, pick }) => consentKey(cli, pick))) : new Set())} />
      {t("missions.swarm.consent", { names: names(unaccepted) })}
    </label>}
    {crew && <dl className="swarm-flow" aria-label={t("missions.swarm.flow")} data-testid="swarm-flow">
      <div><dt>{t("missions.swarm.plan")}</dt><dd>{members.length > 1
        ? <select value={crew.lead.key} disabled={disabled} aria-label={t("missions.swarm.leadPick")} data-testid="swarm-lead"
            onChange={event => change(picks, event.target.value)}>
            {members.filter(({ cli }) => cli.roles.includes("lead")).map(({ cli }) => <option key={cli.key} value={cli.key}>{cli.name}</option>)}
          </select>
        : crew.lead.name}
        {crew.backups[0] && <small className="muted">{t("missions.swarm.planBackup", { name: crew.backups[0].name })}</small>}</dd></div>
      <div><dt>{t("missions.swarm.build")}</dt><dd>{crew.builders.map(cli => cli.name).join(" · ")}
        <small className="muted" title={t("missions.swarm.parallelHint", { max: PER_BINDING_RUNS })}>{t("missions.swarm.parallel", { count: running })}</small></dd></div>
      <div><dt>{t("missions.swarm.review")}</dt><dd>{crew.reviewer?.name ?? t("missions.swarm.reviewOff")}</dd></div>
      {crew.integrator && <div><dt>{t("missions.swarm.merge")}</dt><dd>{crew.integrator.name}</dd></div>}
    </dl>}
    {!loading && others.length > 0 && <ul className="swarm-others muted">
      {others.map(cli => <li key={cli.key}>
        {uncheckedCli(cli) ? <>
          {cli.name} · {t("missions.quickSetup.versionUnknown")} · {t(`missions.settings.probeStatus.${cli.route.detected.installation}`)}
          <code className="mission-quick-setup-path">{cli.route.detected.program}</code>
        </> : t(`missions.swarm.fix.${cli.status}`, { name: cli.name })}{" "}
        {cli.status === "login" ? <CliSignIn cli={cli.route.detected} disabled={disabled} />
          : <button type="button" className="link" disabled={disabled} onClick={() => { pickProvider(cli.key); onOpenSettings(); }}>{t("missions.create.openSettings")}</button>}
      </li>)}
    </ul>}
  </div>;
}

/** Put the keyboard on what keeps the swarm from starting, or on the CLI that was refused. */
export function focusSwarm(container: HTMLElement | null, cli?: string) {
  const field = (cli ? container?.querySelector<HTMLElement>(`.swarm-cli[data-llm="${cli}"] > select`) : null)
    ?? container?.querySelector<HTMLElement>('.swarm-cli[data-failed] input, [data-testid="swarm-consent"]:not(:checked)')
    ?? container?.querySelector<HTMLElement>(".swarm-cli input:not(:checked):not(:disabled)")
    ?? container?.querySelector<HTMLElement>(".swarm-cli input:not(:disabled)")
    ?? container?.querySelector<HTMLElement>(".swarm-others button")
    // Nothing to turn on: an official installation guide, or the button that looks again.
    ?? container?.querySelector<HTMLElement>(".mission-team-single .link")
    ?? container?.querySelector<HTMLElement>(".mission-team-single button");
  const folded = field?.closest("details");
  if (folded) folded.open = true;
  (field ?? container)?.focus();
  // The guides are the last lines of the form: the fixed buttons below would cover them.
  if (folded) field?.scrollIntoView?.({ block: "center" });
}
