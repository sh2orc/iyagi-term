import { type ReactNode, type Ref, useImperativeHandle, useCallback, useEffect, useId, useRef, useState } from "react";
import type { DaemonClient } from "../daemon/client";
import type { Binding } from "../../generated/Binding";
import type { BindingProbeResult } from "../../generated/BindingProbeResult";
import type { CompatibilityGrade } from "../../generated/CompatibilityGrade";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { Role } from "../../generated/Role";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import { bindingLabel, distinctBindingNames, roleLabel, runtimeNames } from "./labels";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import type { MissionTeamDraft } from "./createDraft";
import { useI18n, type MessageParams } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionSetupCatalog } from "../../i18n/missionSetupCatalog";
import { ZAI_MAIN_MODELS } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { openExternal } from "../security/linkOpener";
import { isTauri } from "../bridge/ipc";
import { SUBSCRIPTION_REFRESH_EVENT, getMinimaxKeyStatus, getZaiKeyStatus } from "../subscriptions/client";
import { canAssignRole, sameBindingSelection, validResourcePolicy } from "./bindingSupport";
import { missionError } from "./errors";
import { CUSTOM_MODEL_OPTION, bindingForSave, missionPolicy, newBinding, REVIEWED_TEAM_ROLES } from "./configuration";
import { errorText, newRequestId } from "./viewUtils";
import "./missions.css";
import "./createFlow.css";

registerCatalog("missionSetup", missionSetupCatalog);

const installGuides = [
  ["codex", "https://developers.openai.com/codex/cli/"],
  ["claude", "https://code.claude.com/docs/en/quickstart"],
  ["gemini", "https://geminicli.com/docs/get-started/installation/"],
  ["opencode", "https://opencode.ai/docs/"],
] as const;

function missingCli(cli: DetectedRuntime) {
  return cli.installation === "not_found" ||
    (cli.installation === "verified" && detectedGrade(cli) === "not_installed");
}

const teamRoles: Role[]=[...REVIEWED_TEAM_ROLES];
const roleNames: Partial<Record<Role, string>>={lead:"Lead",builder:"Builder",reviewer:"Reviewer",integrator:"Integrator"};
export { runtimeNames };

/**
 * Claude Code's second provider route: the same executable pointed at Z.ai Coding Plan's
 * Anthropic-compatible endpoint and launched from the app's own key store — the mission
 * equivalent of `claude-exec --provider zai` (the `ccg` launch profile). Z.ai ships no CLI of
 * its own, so `runtime.detect` has no row to report for it and never will; this card is derived
 * from the Claude Code row, keeping its program, version and grade while swapping the provider —
 * and with it the model ids, which the Anthropic route would not accept.
 */
export const ZAI_PROVIDER_ID="zai-coding-plan";
const ZAI_PROVIDER_NAME="Z.ai Coding Plan";
/** The same idea on MiniMax M Plan (`ccm`). The daemon lists its models, so the route is offered
 * only by a daemon that can run it. */
export const MINIMAX_PROVIDER_ID="minimax-m-plan";
/** Routes that launch on a key in the app's own store instead of a CLI sign-in. */
type KeyStore="zai" | "minimax";

/** One card: a detected CLI on one of the provider routes it serves. */
export interface SetupRoute {
  /** State key for the model pick, the consent, the busy flag and the status line. The route
   * detect itself suggested keeps the bare runtime name, so a re-detect leaves it untouched. */
  key: string;
  label: string;
  detected: DetectedRuntime;
  provider: string;
  /** The key a derived route launches on; null for the route detect suggested. */
  keyStore: KeyStore | null;
}

/**
 * Cards to render: detect's own order, each CLI followed by the extra routes it serves. Only an
 * installed Claude Code has one — an executable that was not found cannot run GLM either.
 */
export function setupRoutes(runtimes: DetectedRuntime[]): SetupRoute[] {
  return runtimes.flatMap(detected=>{
    const fallback=detected.runtime==="claude" ? "anthropic" : detected.runtime==="codex" ? "openai" : detected.runtime==="gemini" ? "google" : "";
    const own: SetupRoute={key:detected.runtime,label:runtimeNames[detected.runtime],detected,
      provider:detected.suggested_provider_id || fallback,keyStore:null};
    if (detected.runtime!=="claude" || detected.installation!=="verified" || !detected.program) return [own];
    const routes: SetupRoute[]=[own,{key:`claude:${ZAI_PROVIDER_ID}`,label:`${runtimeNames.claude} · ${ZAI_PROVIDER_NAME}`,
      detected,provider:ZAI_PROVIDER_ID,keyStore:"zai"}];
    if (minimaxModelChoices(detected).length>0) routes.push({key:`claude:${MINIMAX_PROVIDER_ID}`,
      label:`${runtimeNames.claude} · MiniMax M Plan`,detected,provider:MINIMAX_PROVIDER_ID,keyStore:"minimax"});
    return routes;
  });
}

type Tone="progress" | "success" | "blocked" | "error";
/** Keys (not rendered text) survive a language switch while the message stays on screen. */
type Message={key: string; params?: MessageParams} | {text: string} | {probeError: unknown}
  | {probeStatus: Exclude<BindingProbeResult["installation"], "verified">};
interface ActionStatus { route: string; tone: Tone; message: Message; verifiedBindingId?: string }

export type PrepareRoles = (onResolved?: (binding: Binding) => void) => Promise<TeamTemplate["role_bindings"] | null>;
interface MissionTeamProps {
  /** Updated catalog when a connection changed between preparation and mission creation. */
  changedBindings?: Binding[];
  draft?: MissionTeamDraft;
  onDraft?: (draft: MissionTeamDraft) => void;
  startFromTemplate?: boolean;
  autoAssign?: boolean;
  template?: TeamTemplate | null;
  requireReview: boolean;
  disabled: boolean;
  prepare: Ref<PrepareRoles | null>;
  onReady: (ready: boolean) => void;
  onHint?: (message: string | null) => void;
  onSave?: (name: string) => Promise<void>;
  saving?: boolean;
}

export interface QuickSetupProps {
  missionTeam?: MissionTeamProps;
  client: DaemonClient;
  /** Embedded use (e.g. the new-mission dialog): cards only, no heading or intro. */
  compact?: boolean;
  /** Marks this block as a settings row so 설정 검색 can scroll to it. */
  settingId?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  onSetupStart?: () => void;
  onTeamCreated?: (template: TeamTemplate) => void;
  /**
   * The daemon stored this connection (right after saving, and again after the probe
   * records its result) — even when setup stops before a team is created.
   */
  onBindingSaved?: (binding: Binding, probe?: BindingProbeResult) => void;
  /** A verified connection may support an existing task even if team creation failed. */
  renderTaskRecovery?: (bindingId: string) => ReactNode;
  /**
   * What `runtime.detect` reported, handed up after every successful (re-)detect so an
   * embedder can reuse it instead of running detection a second time — each run spawns
   * the installed CLIs. Not called when detection fails: this component owns that error.
   */
  onDetected?: (runtimes: DetectedRuntime[]) => void;
  onOpenCodeSetup?: (program: string) => void;
  onOpenSettings?: () => void;
}

function defaultModel(route: SetupRoute): string {
  // configured_model_id is what the user actually set in the CLI — that's the model they mean to
  // use. proven_model_id is only a sort/default hint (11 §8): picking another model needs no
  // consent. With neither, the first advertised model keeps the picker on a real choice instead
  // of an empty manual entry. Both hints are read off the Anthropic route's own settings and
  // transcripts, so a card whose route cannot launch them falls through to its catalog rather
  // than opening on an id that fails at start.
  const choices=routeModelChoices(route);
  const hinted=[route.detected.configured_model_id,route.detected.proven_model_id]
    .find((id): id is string=>!!id && choices.includes(id));
  return hinted ?? choices[0] ?? "";
}

/**
 * Every model the card offers, in one order: the CLI's configured model, the one live evidence
 * pinned, then the runtime's advertised catalog — deduped. A daemon that predates `models`
 * advertises nothing, so the first two still stand on their own.
 */
export function modelChoices(detected: DetectedRuntime): string[] {
  const advertised=((detected as Partial<DetectedRuntime>).models ?? []).map(entry=>entry.id);
  return [...new Set([detected.configured_model_id,detected.proven_model_id,...advertised,detected.runtime==="gemini" ? "auto" : null].filter((id): id is string=>!!id))];
}

/** Model ids Anthropic itself serves (`claude-*`, the CLI's aliases). Any other id a Claude Code
 * transcript shows answering belongs to another route — Z.ai Coding Plan in practice. Pickers that
 * build an Anthropic-route binding filter the observed list through this; the team template splits
 * the same list the other way to fill its Z.ai group. */
export const ANTHROPIC_ALIAS_MODELS=["opus","sonnet","haiku"];
/** Claude Code's context-window suffix (`opus[1m]`, `claude-fable-5-1[1m]`): the same model at a
 * larger context, never a different one — and `~/.claude/settings.json` stores it that way, so it
 * arrives as `configured_model_id`. Dropped before the alias compare, or a suffixed alias reads as
 * foreign and the shape split files it under Z.ai while the Anthropic group loses it. */
function withoutContextSuffix(id: string): string {
  return id.replace(/\[[^\]]*\]$/,"");
}
export function anthropicModelId(id: string): boolean {
  const base=withoutContextSuffix(id.trim());
  return base.startsWith("claude-")||ANTHROPIC_ALIAS_MODELS.includes(base);
}

/**
 * Models the Z.ai route offers: the Coding Plan's own ids first — a fixed product set, so the card
 * has real choices before this CLI has ever been run on that route — then the ids the daemon
 * observed for the route, then any foreign id an older daemon could only report inside `models`
 * (the same shape split the team-template picker does).
 */
export function zaiModelChoices(detected: DetectedRuntime): string[] {
  const advertised=(detected.alt_models ?? []).filter(alt=>alt.provider_id===ZAI_PROVIDER_ID)
    .flatMap(alt=>alt.models.map(entry=>entry.id));
  const observed=modelChoices(detected).filter(id=>!anthropicModelId(id) && !/^minimax/i.test(id));
  return [...new Set<string>([...ZAI_MAIN_MODELS,...advertised,...observed])];
}

/** Models the daemon runs on the MiniMax route; empty when it does not know the route. */
export function minimaxModelChoices(detected: DetectedRuntime): string[] {
  return (detected.alt_models ?? []).filter(alt=>alt.provider_id===MINIMAX_PROVIDER_ID).flatMap(alt=>alt.models.map(entry=>entry.id));
}

/** Every model one card offers, narrowed to what that card's own route could actually launch. */
export function routeModelChoices(route: SetupRoute): string[] {
  if (route.keyStore==="zai") return zaiModelChoices(route.detected);
  if (route.keyStore==="minimax") return minimaxModelChoices(route.detected);
  // Only ids the Anthropic route serves: a foreign id (GLM through Z.ai) belongs to the card beside
  // this one, and here it would save a binding that cannot run.
  return route.detected.runtime==="claude" ? modelChoices(route.detected).filter(anthropicModelId)
    : modelChoices(route.detected);
}

/**
 * Compatibility grade from runtime.detect (contract A). A daemon that predates the
 * field is graded from the installation and the verified roles it reports.
 */
export function detectedGrade(detected: DetectedRuntime): CompatibilityGrade {
  const reported=(detected as Partial<DetectedRuntime>).grade;
  if (reported) return reported;
  if (detected.installation==="not_found") return "not_installed";
  return teamRoles.every(role=>detected.verified_roles.includes(role)) ? "verified" : "unverified";
}

/** Roles that pass the start gate once the user accepts this version experimentally. */
function experimentalRoles(detected: DetectedRuntime): Role[] {
  return (detected as Partial<DetectedRuntime>).experimental_roles ?? [];
}

export function isUnverifiedGrade(grade: CompatibilityGrade): boolean {
  return grade==="same_line_unverified" || grade==="unverified";
}

/**
 * The grade of one card. Shipped evidence — and the version line it carries — is keyed by provider
 * and auth route (`capability_evidence::shipped_route_matches`), so what detect recorded for the
 * Anthropic login says nothing about the Z.ai or MiniMax route: nobody ran those live. The derived card
 * therefore stays unverified however well the CLI itself is graded, and is opened by this machine's
 * own self-check or the user's experimental consent — the same judgement the team-template picker
 * already makes for a Z.ai pick.
 */
export function routeGrade(route: SetupRoute): CompatibilityGrade {
  const grade=detectedGrade(route.detected);
  return route.keyStore && grade!=="not_installed" ? "unverified" : grade;
}

export interface QuickTeamShape {
  roles: Role[];
  /** false = quick mode: no reviewer, `require_independent_review=false` (contract B). */
  requireReview: boolean;
}

/**
 * The team a set of usable roles can form: all four roles → a reviewed team;
 * Lead and Builder → a quick-mode team without review (Integrator kept when usable);
 * otherwise none.
 */
export function quickTeamShape(available: readonly Role[]): QuickTeamShape | null {
  if (teamRoles.every(role=>available.includes(role))) return {roles:[...teamRoles],requireReview:true};
  if (available.includes("lead") && available.includes("builder")) {
    return {roles:available.includes("integrator") ? ["lead","builder","integrator"] : ["lead","builder"],requireReview:false};
  }
  return null;
}

// Reuse the same saved connection, consent and capability checks for both setup paths.
function effortLevels(route: SetupRoute, model: string) {
  const catalog = route.keyStore
    ? route.detected.alt_models?.find(item => item.provider_id === route.provider)?.models
    : route.detected.models;
  return [...new Set(catalog?.find(item => item.id === model)?.efforts ?? [])];
}

function EffortSelect({ name, levels, value, disabled, change, showDefault, invalid, describedBy }: {
  showDefault?: boolean;
  invalid?: boolean;
  describedBy?: string;
  name: string; levels: string[]; value: string | null; disabled: boolean; change: (value: string) => void;
}) {
  const { t } = useI18n();
  const defaultOnly = !levels.length && value === "";
  if (defaultOnly && !showDefault) return null;
  const label = t(value === null ? "missions.teamPicker.applyEffort" : "missions.teamPicker.effort");
  return <label className="mission-effort">
    <span>{label}</span>
    <select value={value ?? "__mixed__"} disabled={disabled || defaultOnly} data-testid="mission-effort" aria-invalid={invalid || undefined}
      aria-label={label + " · " + name} aria-describedby={describedBy}
      onChange={event => change(event.target.value)}>
      {value === null && <option value="__mixed__" disabled>{t("missions.teamPicker.mixedEffort")}</option>}
      <option value="">{t(defaultOnly ? "missions.teamPicker.defaultOnly" : "missions.settings.effortDefault")}</option>
      {levels.map(level => <option key={level} value={level}>{level}</option>)}
      {value && !levels.includes(value) && <option value={value} disabled={invalid}>{value}</option>}
    </select>
  </label>;
}

// Probing updates capability and version evidence. It must still describe the
// selected CLI, account, model and effort, even if another window edited it.
function sameLaunchTarget(before: Binding, after: Binding) {
  return after.enabled && before.id === after.id && before.runtime === after.runtime &&
    before.program === after.program && before.provider_id === after.provider_id &&
    before.auth_route === after.auth_route && before.credential_ref === after.credential_ref &&
    before.endpoint_ref === after.endpoint_ref && before.model_id === after.model_id &&
    (before.effort ?? null) === (after.effort ?? null);
}

// Effort is part of the daemon's launch identity. Never alter an existing team's
// binding to change the effort of one new mission.
export async function withEffort(client: DaemonClient, source: Binding, effort: string | null, known: Binding[],
  onSaved?: QuickSetupProps["onBindingSaved"]) {
  if ((source.effort ?? null) === effort) return source;
  const existing = known.find(item => item.enabled && item.effort === effort && item.runtime === source.runtime &&
    item.program === source.program && item.provider_id === source.provider_id && item.model_id === source.model_id &&
    item.auth_route === source.auth_route && item.credential_ref === source.credential_ref && item.endpoint_ref === source.endpoint_ref &&
    item.experimental_version === source.experimental_version && item.estimated_run_cost_usd_micros === source.estimated_run_cost_usd_micros &&
    JSON.stringify(item.resource_policy) === JSON.stringify(source.resource_policy));
  const fresh = newBinding(source.runtime);
  const binding = existing ?? (await client.bindingSave({ request_id: newRequestId(), expected_revision: "0", binding: {
    ...source, id: fresh.id, revision: "0", effort, runtime_version: null, checked_at: null,
    capabilities: fresh.capabilities, local_evidence: null,
  } })).binding;
  const expected = { ...source, id: existing?.id ?? fresh.id, effort };
  if (!sameLaunchTarget(expected, binding)) return;
  if (!existing) onSaved?.(binding);
  const probe = await client.bindingProbe({ binding_id: binding.id });
  if (!sameLaunchTarget(expected, probe.binding)) return;
  onSaved?.(probe.binding, probe);
  return probe.installation === "verified" ? probe.binding : undefined;
}

async function probeRoute(client: DaemonClient, route: SetupRoute, model: string, experimentalVersion: string | null,
  report: (tone: Tone, message: Message) => void, onBindingSaved?: QuickSetupProps["onBindingSaved"], effort: string | null = null) {
  const {program,runtime}=route.detected,provider=route.provider;
  const {bindings}=await client.bindingList();
  const matchesRoute=(b: Binding)=>b.runtime===runtime && b.program===program && b.provider_id===provider && b.model_id===model
    && b.auth_route==="subscription" && b.credential_ref===null && b.endpoint_ref===null && b.enabled && (b.effort ?? null)===effort;
  const matches=bindings.filter(matchesRoute);
  const existing=matches.find(binding=>validResourcePolicy(binding.resource_policy)) ?? matches[0];
  // Consent is per connection, once (11 §3.4): a stored consent stands whatever version it
  // names, so an updated CLI reuses the connection instead of asking again.
  const consented=!!existing?.experimental_version;
  let binding: Binding;
  if (existing && (experimentalVersion===null || consented)) {
    report("progress",{key:"missions.quickSetup.step.reuseBinding"});
    binding=existing;
  } else if (existing) {
    // Same connection, first consent: record it.
    report("progress",{key:"missions.quickSetup.step.saveBinding"});
    binding=(await client.bindingSave({request_id:newRequestId(),expected_revision:existing.revision,
      binding:bindingForSave({...existing,experimental_version:experimentalVersion})})).binding;
    onBindingSaved?.(binding);
  } else {
    report("progress",{key:"missions.quickSetup.step.saveBinding"});
    binding=(await client.bindingSave({request_id:newRequestId(),expected_revision:"0",binding:{
      ...newBinding(runtime),label:`${route.label} · ${model}`,program,provider_id:provider,model_id:model,effort,
      auth_route:"subscription",credential_ref:null,endpoint_ref:null,enabled:true,experimental_version:experimentalVersion,
    }})).binding;
    onBindingSaved?.(binding);
  }
  // 저장 응답이 선택한 실행 설정과 달라지면 그 연결을 확인하거나 팀에 넣지 않는다.
  if (!matchesRoute(binding)) {
    report("blocked", { key: "missions.teamPicker.probeChanged" });
    return null;
  }
  if (!validResourcePolicy(binding.resource_policy)) {
    report("blocked", { key: "missions.team.repairConnection", params: { model: bindingLabel(binding) } });
    return null;
  }
  report("progress",{key:"missions.quickSetup.step.probe"});
  let probe: BindingProbeResult;
  try {
    probe=await client.bindingProbe({binding_id:binding.id});
  } catch (probeError) {
    report("error",{probeError});
    return null;
  }
  // The probe stores its result (new revision) whether or not setup continues.
  onBindingSaved?.(probe.binding,probe);
  if (probe.installation!=="verified") {
    report("blocked",{probeStatus:probe.installation});
    return null;
  }
  if (!sameLaunchTarget(binding, probe.binding)) {
    report("blocked", { key: "missions.teamPicker.probeChanged" });
    return null;
  }
  return probe;
}

/**
 * One-click team setup: detect installed CLIs, save (or reuse) one subscription
 * connection, probe it, and create (or reuse) a team only for roles whose automated
 * execution is verified — or, for an unverified CLI version, explicitly accepted as
 * experimental by the user. Nothing unverified is presented as ready.
 */
export function QuickSetup({client, missionTeam, compact=false, settingId, headingRef, onSetupStart, onTeamCreated, onBindingSaved, renderTaskRecovery, onDetected, onOpenCodeSetup, onOpenSettings}: QuickSetupProps): JSX.Element {
  const {t}=useI18n();
  const [runtimes,setRuntimes]=useState<DetectedRuntime[]>([]);
  const [loading,setLoading]=useState(true),[detectError,setDetectError]=useState<string|null>(null);
  const [models,setModels]=useState<Partial<Record<string, string>>>({});
  const [efforts,setEfforts]=useState<Record<string, string>>({});
  /** Cards the user accepted for experimental use, holding the version observed at consent time
   * (display only — consent is per connection and does not expire when the CLI updates, 11 §3.4). */
  const [consents,setConsents]=useState<Partial<Record<string, string>>>({});
  const [busy,setBusy]=useState<string|null>(null),[status,setStatus]=useState<ActionStatus|null>(null);
  /** Whether the app key store holds each route's key — the only credential that route launches on
   * (claude/auth.rs reads it at start time, per connection nothing is stored). `null` means unasked,
   * which is also what a build without the desktop bridge stays on: the card then offers the route
   * without asserting a key state it cannot check. */
  const [keys,setKeys]=useState<Record<KeyStore, boolean|null>>({zai:null,minimax:null});
  const mounted=useRef(true),generation=useRef(0),inFlight=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  // Kept in a ref, and synced by an effect declared before the detect effect below: an inline
  // callback from the parent would otherwise change `detect`'s identity every render and make
  // its mount effect re-detect in a loop.
  const reportDetected=useRef(onDetected);
  useEffect(()=>{reportDetected.current=onDetected;});

  const [guideFallback, setGuideFallback] = useState<string | null>(null);
  const detect=useCallback(async()=>{
    const current=++generation.current;
    const live=()=>mounted.current && current===generation.current;
    setLoading(true);setDetectError(null);setStatus(null);setGuideFallback(null);
    try {
      // A client without the method rejects here instead of throwing during render.
      const result: RuntimeDetectResult=await Promise.resolve().then(()=>client.runtimeDetect());
      if (!live()) return;
      setRuntimes(result.runtimes);
      const routes = setupRoutes(result.runtimes);
      // 사라진 연결이 나중에 다른 기본 모델로 돌아와도 과거의 강도를 물려주지 않는다.
      const routeKeys = new Set(routes.map(route => route.key));
      setEfforts(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => routeKeys.has(key))));
      setModels(previous=>{
        const next: Partial<Record<string, string>>={};
        for (const route of routes) {
          // 탐지된 모델이 없으면 다음 탐지에서 기본값을 다시 찾되, 사용자가 직접 비운 값은 유지한다.
          next[route.key]=previous[route.key] ?? (defaultModel(route) || undefined);
        }
        return next;
      });
      reportDetected.current?.(result.runtimes);
    } catch (error) {
      if (!live()) return;
      setRuntimes([]);setDetectError(errorText(error));
    } finally {
      if (live()) setLoading(false);
    }
  },[client]);
  useEffect(()=>{void detect();},[detect]);
  // The key is registered in Settings → Integrations, outside this component and possibly after it
  // mounted, so the derived cards re-read the store on every detect as well as on mount. A failure
  // leaves the state unknown rather than claiming the key is gone.
  const keyGeneration=useRef(0);
  const readKeys=useCallback(()=>{
    if (!isTauri()) return;
    const current=++keyGeneration.current;
    for (const [store,read] of [["zai",getZaiKeyStatus],["minimax",getMinimaxKeyStatus]] as const) {
      const set=(configured: boolean|null)=>{
        if (mounted.current && current===keyGeneration.current) setKeys(previous=>({...previous,[store]:configured}));
      };
      void read().then(status=>set(status.configured),()=>set(null));
    }
  },[]);
  useEffect(()=>{readKeys();},[readKeys]);
  // The key is registered one card away, in the same settings screen, which announces
  // every save and removal on this event, so the card unlocks (or locks) where the user is looking
  // instead of waiting for a re-detect.
  useEffect(()=>{
    window.addEventListener(SUBSCRIPTION_REFRESH_EVENT,readKeys);
    return()=>window.removeEventListener(SUBSCRIPTION_REFRESH_EVENT,readKeys);
  },[readKeys]);

  const createTeam=async(route: SetupRoute)=>{
    const detected=route.detected,runtime=detected.runtime,model=(models[route.key] ?? "").trim();
    if (inFlight.current || loading || !model || detected.installation!=="verified" || runtime==="opencode") return;
    const effort = efforts[route.key] || null;
    if (effort && !effortLevels(route, model).includes(effort)) return;
    // A derived route launches on the stored key alone: without one the daemon rejects the run with
    // `zai_key_missing` or `minimax_key_missing`, so the card stops here instead of saving a connection that cannot run.
    if (route.keyStore && keys[route.keyStore]===false) return;
    const grade=routeGrade(route);
    if (grade==="not_installed") return;
    // An unverified version runs only with the user's consent. A model other than the pinned one
    // needs none: the runtime's own RESULT_INVALID and plan repair judge model fitness (11 §8).
    const experimental=isUnverifiedGrade(grade);
    const experimentalVersion=experimental && detected.version && consents[route.key]===detected.version ? detected.version : null;
    if (experimental && experimentalVersion===null) return;
    let verifiedBindingId: string | undefined;
    const report=(tone: Tone, message: Message)=>{if (mounted.current) setStatus({route:route.key,tone,message,verifiedBindingId});};
    inFlight.current=true;setBusy(route.key);
    try {
      onSetupStart?.();
      const probe=await probeRoute(client,route,model,experimentalVersion,report,(binding,result)=>{
        if (mounted.current) onBindingSaved?.(binding,result);
      }, effort);
      if (!probe) return;
      verifiedBindingId=probe.binding.id;
      // `supported: true` counts whether it comes from evidence or from the experimental opt-in.
      const supported=teamRoles.filter(role=>canAssignRole(probe.binding,role));
      let shape: QuickTeamShape | null;
      if (experimentalVersion!==null) {
        const allowed=experimentalRoles(detected);
        const usable=supported.filter(role=>allowed.includes(role));
        shape=quickTeamShape(usable);
        if (!shape) {
          const blocked=teamRoles.filter(role=>!usable.includes(role));
          report("blocked",{key:"missions.quickSetup.experimental.rolesBlocked",params:{roles:blocked.map(role=>roleNames[role] ?? role).join(", ")}});
          return;
        }
      } else {
        const unverified=teamRoles.filter(role=>!supported.includes(role));
        if (unverified.length>0) {
          report("blocked",{key:"missions.quickSetup.rolesBlocked",params:{roles:unverified.map(role=>roleNames[role] ?? role).join(", ")}});
          return;
        }
        shape={roles:[...teamRoles],requireReview:true};
      }
      report("progress",{key:"missions.quickSetup.step.team"});
      const id=probe.binding.id;
      const plan=shape;
      const {templates}=await client.templateList({repository_id:null});
      // 한 모델로 시작할 때 기존 팀의 다른 허용 연결이나 한도 초과 시 대체 모델을 가져오지 않는다.
      const matchesTeam = (candidate: TeamTemplate) => candidate.repository_id===null
        && candidate.policy.require_independent_review===plan.requireReview
        && candidate.policy.allowed_binding_ids.length===1 && candidate.policy.allowed_binding_ids[0]===id
        && candidate.role_bindings.length===plan.roles.length
        && plan.roles.every(role=>candidate.role_bindings.some(entry=>entry.role===role &&
          entry.primary_binding_id===id && !entry.fallback_binding_ids.length));
      let template=templates.find(matchesTeam);
      if (!template) {
        const policy=missionPolicy([id]);
        const label=probe.binding.label + (probe.binding.effort ? " · Effort " + probe.binding.effort : "");
        template=(await client.templateSave({request_id:newRequestId(),expected_revision:"0",template:{
          id:newRequestId(),revision:"0",
          label:plan.requireReview ? label : t("missions.quickSetup.reviewSkippedLabel",{label}),
          repository_id:null,
          role_bindings:plan.roles.map(role=>({role,primary_binding_id:id,fallback_binding_ids:[]})),
          policy:plan.requireReview ? policy : {...policy,allowed_roles:[...plan.roles],require_independent_review:false},
        }})).template;
        if (!matchesTeam(template)) {
          report("blocked", { key: "missions.teamPicker.probeChanged" });
          return;
        }
      }
      report("success",{key:"missions.quickSetup.done",params:{label:template.label}});
      if (mounted.current) onTeamCreated?.(template);
    } catch (error) {
      report("error",{text:errorText(error)});
    } finally {
      inFlight.current=false;
      if (mounted.current) setBusy(null);
    }
  };

  // 감지·팀 만들기 동안 단추가 비활성이 되어 브라우저가 초점을 뺀다 — 끝나면 누른 단추로 돌려준다.
  const actionFocus=useRef<HTMLElement|null>(null);
  const rememberFocus=()=>{actionFocus.current=document.activeElement instanceof HTMLElement && document.activeElement!==document.body ? document.activeElement : null;};
  useEffect(()=>{
    const target=actionFocus.current;
    if (loading || busy!==null || !target) return;
    actionFocus.current=null;
    if ((document.activeElement===null || document.activeElement===document.body) && target.isConnected) target.focus();
  },[loading,busy]);

  const render=(message: Message)=>{
    if ("probeError" in message || "probeStatus" in message) return t("missions.quickSetup.probeFailed",{
      reason:"probeError" in message ? missionError(t,message.probeError).message : t(`missions.settings.probeStatus.${message.probeStatus}`),
      action:t("missions.quickSetup.create"),
    });
    return "text" in message ? message.text : t(message.key,message.params);
  };
  const routes=setupRoutes(runtimes);
  const detectHintId=useId();
  const detected = !loading && detectError === null;
  const noneFound = detected && runtimes.every(missingCli);
  const guides = detected ? installGuides.filter(([runtime]) => noneFound ||
    runtimes.some(cli => cli.runtime === runtime && missingCli(cli))) : [];
  const showHint = noneFound || (!!onOpenSettings && detected &&
    runtimes.some(cli => cli.installation !== "verified" || missingCli(cli)));
  const redetect=t("missions.quickSetup.redetect");
  const cards=routes.length>0?<div className="mission-quick-setup-cards">
      {routes.map(route=><RuntimeCard key={route.key} route={route} compact={compact} storedKey={route.keyStore ? keys[route.keyStore] : null}
        onOpenCodeSetup={onOpenCodeSetup}
        // A new model drops this card's last outcome: it described the previous model's attempt.
        model={models[route.key] ?? ""} onModel={value=>{
          setModels(previous=>({...previous,[route.key]:value}));
          if (value.trim() === models[route.key]?.trim()) return;
          setEfforts(previous=>({...previous,[route.key]:""}));
          setStatus(current=>current?.route===route.key ? null : current);
        }}
        effort={efforts[route.key] ?? ""} onEffort={value=>{
          setEfforts(previous=>({...previous,[route.key]:value}));
          setStatus(current=>current?.route===route.key ? null : current);
        }}
        consented={!!route.detected.version && consents[route.key]===route.detected.version}
        onConsent={accepted=>setConsents(previous=>({...previous,[route.key]:accepted && route.detected.version ? route.detected.version : undefined}))}
        busy={busy!==null || loading || !!missionTeam?.disabled} running={busy===route.key} onCreate={()=>{rememberFocus();void createTeam(route);}}
        status={status?.route===route.key ? {tone:status.tone,text:render(status.message)} : null}/>)}
    </div>:null;
  const setupControls = <>
    <div className="mission-quick-setup-toolbar">
      {loading?<span className="muted">{t("missions.quickSetup.detecting")}</span>:null}
      {showHint && <span id={detectHintId} role="status" className="muted">
        {noneFound && t("missions.quickSetup.noneFound",{action:redetect})}
        {onOpenSettings && (noneFound ? " " : "") + t("missions.quickSetup.manualPath", { section: t("missions.settings.advanced") })}
      </span>}
      <button type="button" aria-describedby={showHint || detectError!==null ? detectHintId : undefined} disabled={loading || busy!==null || missionTeam?.disabled}
        onClick={()=>{rememberFocus();readKeys();void detect();}}>{redetect}</button>
      {(showHint || detectError!==null) && onOpenSettings && <button type="button" disabled={busy!==null} aria-describedby={detectHintId} onClick={onOpenSettings}>
        {t(compact ? "missions.create.openSettings" : "missions.settings.advanced")}
      </button>}
    </div>
    {detectError!==null && <p id={detectHintId} role="alert" className="mission-area-error">
      {t("missions.quickSetup.detectFailed",{error:detectError,action:redetect})}
      {onOpenSettings && " " + t("missions.quickSetup.manualPath", { section: t("missions.settings.advanced") })}
    </p>}
    {guides.length > 0 && <div className="mission-quick-setup-toolbar">
      <span className="muted">{t("missions.quickSetup.installGuides")}</span>
      {guides.map(([runtime, url]) => <button key={runtime} type="button" className="link"
        aria-label={t("missions.quickSetup.installGuide", { name: runtimeNames[runtime] })}
        onClick={async () => {
          const current = generation.current;
          const opened = await openExternal(url);
          if (current === generation.current) setGuideFallback(opened ? null : url);
        }}>
        {runtimeNames[runtime]} ↗
      </button>)}
      {guideFallback && <span role="alert">{t("missions.quickSetup.openManually")} <code className="mission-quick-setup-path">{guideFallback}</code></span>}
    </div>}
  </>;
  const needsSetup = noneFound || detectError !== null || !routes.some(route =>
    route.detected.installation === "verified" && route.detected.login === "found" && !route.keyStore);
  return <section className={`mission-quick-setup${compact?" is-compact":""}`} data-testid="mission-quick-setup" data-setting-id={settingId} aria-busy={loading || busy!==null}>
    {compact?null:<>
      <h3 ref={headingRef} tabIndex={-1}>{t("missions.quickSetup.title")}</h3>
      <p className="muted">{t("missions.quickSetup.intro")}</p>
    </>}
    {missionTeam && <MissionTeamPicker key={missionTeam.template?.id ?? ""} {...missionTeam} client={client} routes={routes} keys={keys}
      checking={loading || busy!==null} runtimes={runtimes} />}
    {missionTeam && cards ? <details className="mission-team-single" open={needsSetup}>
      <summary>{t("missions.teamPicker.single")}</summary>
      {setupControls}
      {cards}
    </details> : <>{setupControls}{cards}</>}
    {!busy && status?.verifiedBindingId && status.tone!=="progress" &&
      renderTaskRecovery?.(status.verifiedBindingId)}
  </section>;
}

type TeamOption = {
  id: string;
  levels: string[];
  runtime: Binding["runtime"];
  label: string;
  roles: Role[];
  automatic: boolean;
  source: { saved: Binding } | { route: SetupRoute; model: string; consent: string | null };
};

function verifiedSuggestion(choice: TeamOption) {
  return choice.automatic && "route" in choice.source && !choice.source.consent &&
    choice.source.route.detected.login === "found";
}

function MissionTeamPicker({ client, routes, keys, runtimes, template, draft, onDraft, startFromTemplate, autoAssign, requireReview, disabled, checking, prepare, onReady, onHint, onSave, saving, changedBindings }:
  MissionTeamProps & { client: DaemonClient; routes: SetupRoute[]; keys: Record<KeyStore, boolean | null>;
    runtimes: DetectedRuntime[]; checking: boolean }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<Binding[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const saveButton = useRef<HTMLButtonElement>(null);
  const [suggested, setSuggested] = useState<MissionTeamDraft["picks"]>({});
  const [localDraft, setLocalDraft] = useState<MissionTeamDraft>();
  const selection = onDraft ? draft : localDraft;
  const setSelection = onDraft ?? setLocalDraft;
  const customizing = !!selection;
  const efforts: MissionTeamDraft["efforts"] = selection?.efforts ?? {};
  const roleEfforts: Partial<Record<Role, string>> = selection?.roleEfforts ?? {};
  const teamName = selection?.teamName ?? "";
  const [restoreName] = useState(!!teamName);
  const [previous, setPrevious] = useState<Omit<MissionTeamDraft, "teamName"> | null>(null);
  const [consent, setConsent] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!customizing) {
      setPrevious(null);
      setConsent("");
      setError("");
    }
  }, [customizing]);
  useEffect(() => {
    let alive = true;
    if (!checking) void client.bindingList().then(result => {
      if (alive) { setSaved(result.bindings); setCatalogError(false); }
    }, () => {
      if (alive) { setSaved([]); setCatalogError(true); }
    });
    return () => { alive = false; };
  }, [client, runtimes, checking]);
  useEffect(() => {
    if (!changedBindings) return;
    setSaved(changedBindings);
    setCatalogError(false);
    setConsent("");
    setPrevious(null);
  }, [changedBindings]);

  const choices: TeamOption[] = [];
  for (const route of routes) {
    const cli = route.detected;
    const grade = routeGrade(route);
    if (cli.installation !== "verified" || !cli.program || cli.runtime === "opencode" || grade === "not_installed"
      || (route.keyStore && keys[route.keyStore] === false)) continue;
    const experimental = isUnverifiedGrade(grade);
    if (experimental && !cli.version) continue;
    // Locally verified CLIs can have no shipped roles. The probe below checks actual role support.
    const roles = experimental ? experimentalRoles(cli) : grade === "verified_locally" ? teamRoles : cli.verified_roles;
    for (const model of routeModelChoices(route)) {
      choices.push({
        id: JSON.stringify([route.key, cli.program, route.provider, model]), runtime: cli.runtime, roles,
        label: `${route.label} · ${model}`, automatic: roles.length > 0 && !route.keyStore && cli.login !== "not_found",
        levels: effortLevels(route, model), source: { route, model, consent: experimental ? cli.version : null },
      });
    }
  }
  for (const binding of saved ?? []) {
    const roles = teamRoles.filter(role => canAssignRole(binding, role));
    const route = routes.find(item => item.detected.runtime === binding.runtime && item.provider === binding.provider_id &&
      item.detected.program === binding.program);
    if (roles.length) choices.push({
      id: binding.id, runtime: binding.runtime, roles, automatic: false,
      label: bindingLabel({ ...binding, effort: null }),
      levels: route ? effortLevels(route, binding.model_id) : [],
      source: { saved: binding },
    });
  }
  const roles = teamRoles.filter(role => requireReview || role !== "reviewer");
  const available = (role: Role) => choices.filter(option => option.roles.includes(role));
  // Re-detection can change login or role support without changing the option ID.
  // Keep the original suggestion for a later successful scan, never in a manual edit.
  const picks = { ...(selection?.picks ?? suggested) };
  const lostSuggestions: Role[] = [];
  if (autoAssign && !template && !customizing) {
    for (const role of teamRoles) {
      if (!picks[role] || available(role).some(item => item.id === picks[role] && verifiedSuggestion(item))) continue;
      delete picks[role];
      if (roles.includes(role)) lostSuggestions.push(role);
    }
  }
  const hasIntegrator = available("integrator").some(option => option.id === picks.integrator);
  const shared = choices.filter(option => roles.every(role =>
    (role === "integrator" && !hasIntegrator) || option.roles.includes(role)));
  const storedEffort = (choice: TeamOption) => "saved" in choice.source ? choice.source.saved.effort ?? "" : "";
  const baseEffort = (choice: TeamOption) => efforts[choice.id] ?? storedEffort(choice);
  const assignments = roles.map(role => {
    const choice = available(role).find(option => option.id === picks[role]);
    return { role, choice, effort: choice ? roleEfforts[role] ?? baseEffort(choice) : "" };
  });
  // Several roles can use the same connection with different launch settings.
  const groups = new Map<TeamOption, Map<string, Role[]>>();
  for (const { role, choice, effort } of assignments) {
    if (!choice) continue;
    const levels = groups.get(choice) ?? new Map<string, Role[]>();
    levels.set(effort, [...(levels.get(effort) ?? []), role]);
    groups.set(choice, levels);
  }
  const selected = [...groups.keys()];
  const launches = [...groups].flatMap(([choice, levels]) => [...levels].map(([effort, roles]) => ({ choice, effort, roles })));
  const effortOf = (choice: TeamOption) => {
    const levels = groups.get(choice);
    if (!levels) return baseEffort(choice);
    return levels.size === 1 ? [...levels.keys()][0] : null;
  };
  const optionEffort = (choice: TeamOption, role?: Role) => {
    if (!role) return effortOf(choice);
    return picks[role] === choice.id ? roleEfforts[role] ?? baseEffort(choice) : baseEffort(choice);
  };
  // An override can make two saved connections look identical in just one role's menu.
  const names = new Map<Role | undefined, ReturnType<typeof distinctBindingNames>>();
  const choiceName = (choice: TeamOption, name = choice.label, role?: Role) => {
    if (!("saved" in choice.source)) return name;
    let distinct = names.get(role);
    if (!distinct) {
      distinct = distinctBindingNames(choices.flatMap(item => "saved" in item.source
        ? [{ ...item.source.saved, effort: optionEffort(item, role) || null }] : []));
      names.set(role, distinct);
    }
    return distinct(choice.source.saved, name);
  };
  const unsupported = (choice: TeamOption, value: string) =>
    !!value && value !== storedEffort(choice) && !choice.levels.includes(value);
  const invalidEfforts = launches.filter(({ choice, effort }) => unsupported(choice, effort));
  const invalidEffort = invalidEfforts[0];
  const hintId = useId();
  const affectedRoles = invalidEfforts.flatMap(item => item.roles);
  const assignedRoles = (choice: TeamOption) => assignments.filter(item => item.choice === choice)
    .map(item => roleLabel(t, item.role)).join(" · ");
  const optionLabel = (choice: TeamOption, role?: Role) => {
    const effort = optionEffort(choice, role);
    if (effort === null) return choiceName(choice) + " · " + t("missions.teamPicker.mixedEffort");
    return choiceName(choice, effort ? choice.label + " · Effort " + effort : choice.label, role);
  };
  const risks = launches.filter(({ choice, effort }) => "saved" in choice.source
    ? choice.source.saved.experimental_version && effort !== storedEffort(choice)
    : choice.source.consent);
  const signature = JSON.stringify(risks.map(({ choice, effort }) => [choice.id, effort,
    "saved" in choice.source ? choice.source.saved.experimental_version : choice.source.consent]));
  const complete = assignments.every(({ role, choice }) => choice || (role === "integrator" && !picks[role]));
  const missingPick = assignments.some(({ role, choice }) => picks[role] && !choice);
  const loading = checking || (saved === null && (missingPick || !!startFromTemplate));
  const ready = complete && !loading && !invalidEffort && (!risks.length || consent === signature);
  useEffect(() => {
    onReady(ready);
    return () => onReady(false);
  }, [ready, onReady]);
  const hint = loading ? t("missions.create.submitReason.checking")
    : !choices.some(option => option.roles.length) ? t("missions.teamPicker.unavailable")
    : invalidEfforts.length > 1 ? t("missions.teamPicker.effortsUnavailable", {
      roles: affectedRoles.map(role => roleLabel(t, role)).join(", "),
    })
    : invalidEffort ? t("missions.teamPicker.effortUnavailable", {
      model: invalidEffort.roles.length === roles.length ? invalidEffort.choice.label
        : invalidEffort.roles.map(role => roleLabel(t, role)).join(" · ") + " · " + invalidEffort.choice.label,
      effort: invalidEffort.effort,
    })
    : lostSuggestions.length ? t("missions.teamPicker.suggestionLost", {
      roles: lostSuggestions.map(role => roleLabel(t, role)).join(", "),
    })
    : missingPick ? t("missions.teamPicker.modelUnavailable")
    : complete && !ready ? t("missions.teamPicker.consent")
    : selected.length && !complete ? t("missions.teamPicker.missing", {
      roles: assignments.filter(({ choice, role }) => !choice && (role !== "integrator" || picks[role]))
        .map(({ role }) => roleLabel(t, role)).join(", "),
    }) : null;
  useEffect(() => {
    onHint?.(hint);
    return () => onHint?.(null);
  }, [hint, onHint]);
  // Copy, fill, reset and undo can remove the focused button. Keep keyboard users in the editor.
  const editor = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    const restore = restoreFocus.current;
    restoreFocus.current = false;
    if (!restore || document.activeElement !== document.body || !editor.current) return;
    const selects = [...editor.current.querySelectorAll("select")];
    const next = selects.find(select => select.getAttribute("aria-invalid") === "true" || (!select.value && select.required))
      ?? editor.current.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? selects[0];
    next?.focus();
  }, [suggested, selection]);
  const templatePicks: typeof picks = {};
  for (const entry of template?.role_bindings ?? []) {
    if (roles.includes(entry.role) && available(entry.role).some(option => option.id === entry.primary_binding_id)) {
      templatePicks[entry.role] = entry.primary_binding_id;
    }
  }
  // Assign the most constrained roles first. Many models from one CLI still count as one choice.
  const defaults = new Map(roles.map(role => {
    const byCli = new Map<Binding["runtime"], TeamOption>();
    for (const option of available(role)) {
      if (option.automatic && (!lostSuggestions.length || verifiedSuggestion(option)) && !byCli.has(option.runtime)) {
        byCli.set(option.runtime, option);
      }
    }
    return [role, [...byCli.values()]] as const;
  }));
  const unassigned = [...defaults].filter(([role, options]) =>
    options.length && !assignments.some(item => item.role === role && item.choice));
  const canFill = unassigned.length > 0;
  const hasPicks = roles.some(role => picks[role]);
  const distribution = new Map<Binding["runtime"], number>();
  for (const { choice } of assignments) {
    if (choice) distribution.set(choice.runtime, (distribution.get(choice.runtime) ?? 0) + 1);
  }
  const distribute = (verifiedOnly: boolean) => {
    const next = { ...picks };
    const load = new Map(distribution);
    const eligible = unassigned.map(([role, options]) => [role, verifiedOnly
      ? options.filter(verifiedSuggestion)
      : options] as const);
    for (const [role, candidates] of eligible.sort((a, b) => a[1].length - b[1].length)) {
      if (!candidates.length) continue;
      const pick = candidates.reduce((best, option) =>
        (load.get(option.runtime) ?? 0) < (load.get(best.runtime) ?? 0) ? option : best);
      next[role] = pick.id;
      load.set(pick.runtime, (load.get(pick.runtime) ?? 0) + 1);
    }
    return next;
  };

  // Suggest only complete, verified assignments. No network probe, binding write or
  // template save happens here. A clear or manual edit always wins over detection.
  useEffect(() => {
    if (startFromTemplate && template && !checking && !disabled && !customizing) {
      if (roles.some(role => templatePicks[role] !== picks[role])) setSuggested(templatePicks);
      return;
    }
    if (!autoAssign || template || checking || disabled || customizing || !canFill || lostSuggestions.length) return;
    const next = distribute(true);
    if (roles.every(role => role === "integrator" || next[role]) && roles.some(role => next[role] !== picks[role])) {
      setSuggested(next);
    }
  });
  const compactTeam = (selection?.compact ?? !!(autoAssign || startFromTemplate)) && complete && !error;
  const editDraft = (patch: Partial<MissionTeamDraft>, undo = false) => {
    if (patch.picks || patch.efforts || patch.roleEfforts) {
      restoreFocus.current = !!editor.current?.contains(document.activeElement);
      setPrevious(undo ? null : { picks, efforts, roleEfforts, compact: compactTeam });
      setConsent("");
    }
    setSelection({ picks, efforts, roleEfforts, teamName, compact: compactTeam, ...patch });
    setError("");
  };
  const update = (next: typeof picks, wholeTeam?: TeamOption) => {
    const overrides = { ...roleEfforts };
    const level = wholeTeam && effortOf(wholeTeam);
    for (const role of teamRoles) {
      if (level != null || next[role] !== picks[role]) delete overrides[role];
    }
    // Applying a model already used by one role also applies the effort shown in the menu.
    editDraft({ picks: next, roleEfforts: overrides, compact: !!wholeTeam,
      efforts: wholeTeam && level != null ? { ...efforts, [wholeTeam.id]: level } : efforts });
  };
  const setSharedEffort = (choice: TeamOption, value: string) => {
    const overrides = { ...roleEfforts };
    for (const role of teamRoles) if (picks[role] === choice.id) delete overrides[role];
    editDraft({ efforts: { ...efforts, [choice.id]: value }, roleEfforts: overrides });
  };
  const applyToTeam = (choice: TeamOption) => {
    const next = teamRoles.filter(role => choice.roles.includes(role) &&
      (role !== "integrator" || !complete || !!picks.integrator));
    update(Object.fromEntries(next.map(role => [role, choice.id])), choice);
  };
  const resetUnavailableEfforts = () => {
    const next = { ...efforts };
    const overrides = { ...roleEfforts };
    for (const { choice, roles: affected } of invalidEfforts) {
      for (const role of affected) {
        if (overrides[role] !== undefined) overrides[role] = "";
        else next[choice.id] = "";
      }
    }
    editDraft({ efforts: next, roleEfforts: overrides });
  };
  const choosingModel = autoAssign && !customizing && !hasPicks && shared.length > 0;
  const showRoles = !compactTeam && !choosingModel && choices.length > 0;

  // Resolve each connection and effort once, then check support for every assigned role.
  useImperativeHandle(prepare, () => !ready ? null : async (onResolved?: (binding: Binding) => void) => {
    setError("");
    const resolved = new Map<string, Binding>();
    const latest = selected.some(({ source }) => "saved" in source) ? (await client.bindingList()).bindings : [];
    // Check all saved roles before saving or probing any new connections. Other
    // missions using the same CLI can advance its run counters while we edit.
    const changed = assignments.filter(({ role, choice }) => {
      if (!choice || !("saved" in choice.source)) return false;
      const current = latest.find(item => item.id === choice.id);
      return !current || !sameBindingSelection(choice.source.saved, current) || !canAssignRole(current, role);
    });
    if (changed.length) {
      const nextEfforts = { ...efforts };
      const overrides = { ...roleEfforts };
      for (const { choice } of changed) if (choice) {
        delete nextEfforts[choice.id];
        for (const role of teamRoles) if (picks[role] === choice.id) delete overrides[role];
      }
      setSaved(latest);
      setPrevious(null);
      setConsent("");
      setSelection({ picks, efforts: nextEfforts, roleEfforts: overrides, teamName, compact: false });
      setError(t("missions.teamPicker.changed", { roles: changed.map(item => roleLabel(t, item.role)).join(", ") }));
      return null;
    }
    const result: TeamTemplate["role_bindings"] = [];
    const byBindingId = new Map<string, Binding>();
    for (const { role, choice, effort: level } of assignments) {
      if (!choice) continue;
      const key = JSON.stringify([choice.id, level]);
      let binding = resolved.get(key);
      let failure = "";
      if (!binding) {
        const source = choice.source;
        const effort = level || null;
        if ("saved" in source) {
          const current = latest.find(item => item.id === source.saved.id);
          if (current) binding = await withEffort(client, current, effort, latest);
        } else {
          const probe = await probeRoute(client, source.route, source.model, source.consent, (_tone, message) => {
            if ("probeError" in message) failure = missionError(t, message.probeError).message;
            if ("probeStatus" in message) failure = t(`missions.settings.probeStatus.${message.probeStatus}`);
            if ("key" in message && message.key === "missions.teamPicker.probeChanged") failure = t(message.key);
            if ("key" in message && message.key === "missions.team.repairConnection") failure = t(message.key, message.params);
          }, undefined, effort);
          binding = probe?.binding;
        }
        if (binding && (binding.effort ?? null) !== effort) binding = undefined;
      }
      if (!binding || !canAssignRole(binding, role)) {
        setError([t("missions.teamPicker.failed", { role: roleLabel(t, role), model: optionLabel(choice, role) }), failure].filter(Boolean).join(" "));
        return null;
      }
      // A detected model and a saved connection can resolve to the same ID.
      // Do not merge different launch settings if that ID changed during setup.
      const prior = byBindingId.get(binding.id);
      if (prior && !sameLaunchTarget(prior, binding)) {
        setError(t("missions.teamPicker.probeChanged"));
        return null;
      }
      resolved.set(key, binding);
      if (!prior || BigInt(binding.revision) > BigInt(prior.revision)) byBindingId.set(binding.id, binding);
      result.push({ role, primary_binding_id: binding.id, fallback_binding_ids: [] });
    }
    if (onResolved) byBindingId.forEach(onResolved);
    return result;
  });

  const locked = disabled || loading;
  const save = async () => {
    if (!onSave || locked || !ready || !teamName.trim()) return;
    setError("");
    try {
      await onSave(teamName.trim());
    } catch (cause) {
      setError(t("missions.teamPicker.saveFailed", { reason: missionError(t, cause).message }));
    }
  };
  useEffect(() => {
    if (error && !locked && document.activeElement === document.body) saveButton.current?.focus();
  }, [error, locked]);
  return <div ref={editor} className="mission-role-picker" data-testid="mission-role-picker">
    <div className="mission-role-picker-head">
      <strong>{t("missions.teamPicker.title")}</strong>
      {(compactTeam || choosingModel || (complete && !error)) && <button type="button" disabled={locked}
        data-testid="edit-cli-team" aria-expanded={showRoles}
        onClick={() => { restoreFocus.current = true; editDraft({ compact: showRoles }); }}>
        {t(showRoles ? "missions.crew.compact" : "missions.teamPicker.edit")}
      </button>}
      {(showRoles || lostSuggestions.length > 0) && canFill && <button type="button" data-testid="assign-clis" disabled={locked}
        onClick={() => update(distribute(false))}>{t(missingPick || lostSuggestions.length ? "missions.teamPicker.replaceMissing"
          : hasPicks ? "missions.teamPicker.fill" : "missions.teamPicker.auto")}</button>}
      {!compactTeam && !canFill && ready && <span>✓ {t("missions.teamPicker.assigned")}</span>}
    </div>
    {shared.length > 0 && <label className="mission-shared-model">
      <span>{t("missions.teamPicker.shared")}</span>
      <select data-testid="assign-team-model" disabled={locked}
        value={complete && selected.length === 1 ? selected[0].id : ""}
        onChange={event => {
          const choice = shared.find(option => option.id === event.target.value);
          if (choice) applyToTeam(choice);
        }}>
        <option value="" disabled>{t(complete ? "missions.teamPicker.mixed" : "missions.settings.selectModel")}</option>
        {shared.filter(choice => "route" in choice.source).map(choice =>
          <option key={choice.id} value={choice.id}>{optionLabel(choice)}</option>)}
        {shared.some(choice => "saved" in choice.source) && <optgroup label={t("missions.settings.savedConnections")}>
          {shared.filter(choice => "saved" in choice.source).map(choice =>
            <option key={choice.id} value={choice.id}>{optionLabel(choice)}</option>)}
        </optgroup>}
      </select>
    </label>}
    {!showRoles && selected.length > 0 && <div className="mission-role-preview"
      data-testid={compactTeam ? "auto-cli-team" : undefined}>
      {selected.map(choice => {
        const names = assignedRoles(choice);
        const sharedByTeam = complete && selected.length === 1 && shared.includes(choice);
        const level = effortOf(choice);
        const invalid = invalidEfforts.some(item => item.choice === choice);
        const canShare = selected.length > 1 && !invalid && level !== null && shared.includes(choice);
        return <div className="mission-effort-row" key={choice.id} data-cli={choice.runtime}>
          <strong className={sharedByTeam ? "mission-sr-only" : undefined}><bdi>{choiceName(choice)}</bdi></strong>
          {level === null ? launches.filter(item => item.choice === choice).map(item =>
            <span key={item.effort} className="mission-effort-summary" data-invalid={unsupported(choice, item.effort) || undefined}>
              {item.roles.map(role => roleLabel(t, role)).join(" · ")}
              <b>{unsupported(choice, item.effort) && "! "}{item.effort || t("missions.settings.effortDefault")}</b>
            </span>) : <span>{names}</span>}
          <EffortSelect name={names + " · " + choiceName(choice)} levels={choice.levels} value={level}
            disabled={locked} showDefault invalid={invalid}
            describedBy={!loading && invalid ? hintId : undefined}
            change={value => setSharedEffort(choice, value)} />
          {canShare && <button type="button" className="mission-team-apply link" disabled={locked}
            aria-label={t("missions.teamPicker.applyToAllNamed", { model: optionLabel(choice) })}
            onClick={() => applyToTeam(choice)}>{t("missions.teamPicker.applyToAll")}</button>}
        </div>;
      })}
    </div>}
    {compactTeam && previous && <button type="button" className="link" disabled={locked}
      onClick={() => editDraft(previous, true)}>{t("missions.teamPicker.undo")}</button>}
    {template && !hasPicks && Object.keys(templatePicks).length > 0 &&
      <button type="button" className="mission-role-copy" disabled={locked} onClick={() => update(templatePicks)}>
        {t("missions.teamPicker.copy", { team: template.label })}
      </button>}
    {!compactTeam && (hasPicks || previous) && <div className="mission-role-mix">
      {[...distribution].map(([runtime, count]) =>
        <span key={runtime} data-cli={runtime}>{runtimeNames[runtime]} <b>× {count}</b></span>)}
      {hasPicks && <button type="button" className="link" disabled={locked}
        onClick={() => editDraft({ picks: {}, efforts: {}, roleEfforts: {}, compact: false })}>
        {t("missions.teamPicker.clear")}
      </button>}
      {previous && <button type="button" className="link" disabled={locked} onClick={() => editDraft(previous, true)}>
        {t("missions.teamPicker.undo")}
      </button>}
    </div>}
    {showRoles && assignments.map(({ role, choice: current, effort }) => {
      const options = available(role);
      const shortcuts = defaults.get(role) ?? [];
      return <div className="mission-role-line" key={role} data-cli={current?.runtime}>
        <span>{roleLabel(t, role)}</span>
        {shortcuts.length > 1 && <div className="mission-role-shortcuts" role="group" aria-label={roleLabel(t, role)}>
          {shortcuts.map(option => {
            const { runtime } = option;
            const active = current?.runtime === runtime;
            return <button type="button" key={runtime} disabled={locked} data-cli={runtime}
              aria-pressed={active} title={optionLabel(active && current ? current : option, role)}
              onClick={() => { if (!active) update({ ...picks, [role]: option.id }); }}>
              {runtimeNames[runtime]}
            </button>;
          })}
        </div>}
        <div className="mission-role-model">
          <select required={role !== "integrator"} aria-label={roleLabel(t, role)} data-testid={`assign-${role}`} disabled={locked}
            aria-invalid={(!loading && ((!current && !!picks[role]) || lostSuggestions.includes(role))) || undefined}
            aria-describedby={!loading && lostSuggestions.includes(role) ? hintId : undefined}
            value={picks[role] ?? ""} onChange={event => update({ ...picks, [role]: event.target.value })}>
            {!current && picks[role] && <option value={picks[role]} disabled>{t("missions.office.modelUnknown")}</option>}
            <option value="">{t(role === "integrator" ? "missions.create.optional" : "missions.settings.selectModel")}</option>
            {options.filter(option => "route" in option.source).map(option =>
              <option key={option.id} value={option.id}>{optionLabel(option, role)}</option>)}
            {options.some(option => "saved" in option.source) && <optgroup label={t("missions.settings.savedConnections")}>
              {options.filter(option => "saved" in option.source).map(option =>
                <option key={option.id} value={option.id}>{optionLabel(option, role)}</option>)}
            </optgroup>}
          </select>
          {current && <EffortSelect name={roleLabel(t, role) + " · " + choiceName(current, current.label, role)}
            levels={current.levels} value={effort} disabled={locked} showDefault invalid={unsupported(current, effort)}
            describedBy={!loading && unsupported(current, effort) ? hintId : undefined}
            change={value => editDraft({ roleEfforts: { ...roleEfforts, [role]: value } })} />}
        </div>
      </div>;
    })}
    {showRoles && !hint && <p className="muted" role="status">{selected.length
      ? t("missions.teamPicker.summary")
      : t("missions.teamPicker.hint")}</p>}
    {risks.length > 0 && <div className="mission-quick-setup-experimental">
      <label><input type="checkbox" checked={consent === signature} disabled={locked}
        onChange={event => setConsent(event.target.checked ? signature : "")} />
        {t("missions.quickSetup.experimental.use")}</label>
      <p>{t("missions.settings.teamExperimentalRisk", {
        models: risks.map(({ choice, roles }) => optionLabel(choice, roles[0])).join(", "),
      })}</p>
    </div>}
    {hint && !loading && <p id={hintId} role="status">{hint}</p>}
    {invalidEffort && !loading && <button type="button" className="mission-effort-repair"
      disabled={locked} aria-describedby={hintId} onClick={resetUnavailableEfforts}>
      {t("missions.teamPicker.resetUnavailable", { count: affectedRoles.length })}
    </button>}
    {onSave && <details className="mission-role-save" open={restoreName}>
      <summary>{t("missions.teamPicker.saveAs")}</summary>
      <p className="muted">{t("missions.teamPicker.saveHint")}</p>
      <div>
        <input type="text" data-testid="role-team-name" value={teamName} disabled={locked}
          aria-label={t("missions.settings.teamName")} placeholder={t("missions.settings.teamName")}
          onChange={event => editDraft({ teamName: event.target.value })}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            void save();
          }} />
        <button type="button" ref={saveButton} data-testid="role-team-save" disabled={locked || !ready || !teamName.trim()}
          onClick={() => void save()}>{t(saving ? "missions.teamPicker.saving" : "missions.settings.saveTeam")}</button>
      </div>
    </details>}
    {catalogError && <p role="alert">{t("missions.office.catalogError")}</p>}
    {error && <p role="alert" className="mission-area-error">{error}</p>}
  </div>;
}

const gradeBadge: Record<CompatibilityGrade, {key: string; tone: "is-verified" | "is-partial" | "is-blocked"}>={
  verified:{key:"missions.quickSetup.grade.verified",tone:"is-verified"},
  // 이 PC의 자가 진단·성공 실행이 네 역할을 열었다 — 출시 증거와 같은 무게로 보여 준다(11 §8).
  verified_locally:{key:"missions.quickSetup.grade.verified_locally",tone:"is-verified"},
  same_line_unverified:{key:"missions.quickSetup.grade.same_line_unverified",tone:"is-partial"},
  unverified:{key:"missions.quickSetup.grade.unverified",tone:"is-blocked"},
  not_installed:{key:"missions.quickSetup.grade.not_installed",tone:"is-blocked"},
};

function RuntimeCard({route, compact, storedKey, model, onModel, effort, onEffort, consented, onConsent, busy, running, onCreate, onOpenCodeSetup, status}: {
  effort: string; onEffort: (value: string) => void;
  onOpenCodeSetup?: QuickSetupProps["onOpenCodeSetup"];
  route: SetupRoute; compact: boolean; storedKey: boolean | null; model: string; onModel: (value: string) => void;
  consented: boolean; onConsent: (accepted: boolean) => void;
  busy: boolean; running: boolean; onCreate: () => void; status: {tone: Tone; text: string} | null;
}): JSX.Element {
  const {t}=useI18n();
  const reasonId=useId(),riskId=useId(),probeId=useId();
  const detected=route.detected;
  const name=route.label;
  const trimmed=model.trim();
  const levels=effortLevels(route, trimmed);
  const effortHintId=useId();
  const grade=routeGrade(route);
  const missing=detected.installation==="not_found" || (detected.installation==="verified" && grade==="not_installed");
  const opencode=detected.runtime==="opencode";
  const verifiedRoles=teamRoles.filter(role=>detected.verified_roles.includes(role));
  const choices=routeModelChoices(route);
  // Manual entry is a mode, not a value: while it is on, the select stays on "enter manually" even
  // when the typed id happens to match a choice, so the text field does not vanish mid-word.
  const [manual,setManual]=useState(false);
  const manualEntry=choices.length===0 || manual || !choices.includes(model);
  const installed=!missing && detected.installation==="verified";
  const invalidEffort=installed && !opencode && !!effort && !levels.includes(effort);
  // Consent is needed only where this version has no evidence at all — a model other than the
  // pinned one is not a reason to ask (11 §8).
  const unverified=installed && !opencode && isUnverifiedGrade(grade);
  const experimentalShape=quickTeamShape(experimentalRoles(detected));
  const canConsent=unverified && experimentalShape!==null && !!detected.version;
  const needsConsent=unverified && !consented;
  // A key the store does not have is the one thing this card cannot fix on its own.
  const keyBlocked=route.keyStore!==null && storedKey===false;
  const disabled=busy || missing || opencode || !installed || !trimmed || invalidEffort || needsConsent || keyBlocked || (unverified && !canConsent);
  // Installed and usable except for the model field: say so next to the disabled button.
  const needsModel=installed && !opencode && !trimmed && !needsConsent && !keyBlocked;
  const consentMissing=canConsent && needsConsent;
  const withCommand=(key: string, command: string)=>{
    const [before,after=""]=t(key).split("{command}");
    return <>{before}<code>{command}</code>{after}</>;
  };
  // A derived route ignores the CLI's Anthropic sign-in entirely — what decides whether it can run
  // is the stored key, so that is what the card reports in the same place.
  const login=route.keyStore ? t(`missions.quickSetup.${route.keyStore}Key.${storedKey===null ? "unknown" : storedKey ? "found" : "missing"}`)
    : detected.runtime==="gemini" ? withCommand("missions.quickSetup.login.gemini","gemini")
    : detected.login==="found" ? t("missions.quickSetup.login.found")
    : detected.login==="unknown" ? <>
        {t("missions.quickSetup.login.unknown")}
        {installed && detected.runtime==="codex" && <> · {withCommand("missions.quickSetup.login.help.codex","codex login")}</>}
        {installed && detected.runtime==="claude" && <> · {withCommand("missions.quickSetup.login.help.claude","claude")}</>}
      </>
    : detected.runtime==="codex" ? withCommand("missions.quickSetup.login.not_found.codex","codex login")
    : detected.runtime==="claude" ? withCommand("missions.quickSetup.login.not_found.claude","claude")
    : t("missions.quickSetup.login.not_found.other");
  let badge: JSX.Element;
  if (missing) {
    badge=<p id={probeId} className="mission-quick-setup-badge is-blocked" data-grade="not_installed">{t(gradeBadge.not_installed.key,{action:t("missions.quickSetup.redetect")})}</p>;
  } else if (detected.installation!=="verified") {
    badge=<p id={probeId} className="mission-quick-setup-badge is-blocked">{t(`missions.settings.probeStatus.${detected.installation}`)}</p>;
  } else {
    const {key,tone}=gradeBadge[grade];
    const partial=grade==="verified" && verifiedRoles.length>0 && verifiedRoles.length<teamRoles.length;
    badge=<div className={`mission-quick-setup-badge ${tone}`} data-grade={grade}>
      <p>{t(key)}</p>
      {partial?<>
        <p>{t("missions.quickSetup.verified.partial",{roles:verifiedRoles.map(role=>roleNames[role] ?? role).join(", ")})}</p>
        <p>{t("missions.quickSetup.verified.partialNote")}</p>
      </>:null}
    </div>;
  }
  const version=detected.version ?? t("missions.quickSetup.versionUnknown");
  return <div role="group" aria-label={name} data-runtime={detected.runtime} data-provider={route.provider}
    className={`mission-quick-setup-runtime${missing?" is-missing":""}`}>
    <div className="mission-quick-setup-head">
      <strong>{name}</strong>
      {missing?null:<span className="muted">{detected.version ? t("missions.quickSetup.version",{version:detected.version}) : t("missions.quickSetup.versionUnknown")}</span>}
    </div>
    {detected.program?<code className="mission-quick-setup-path">{detected.program}</code>:null}
    {route.keyStore?<p className="muted mission-quick-setup-route">{t(`missions.quickSetup.${route.keyStore}Route`)}</p>:null}
    {missing?null:<p className="mission-quick-setup-login">{login}</p>}
    {badge}
    {opencode ? installed && <p className="muted">{t(compact ? "missions.quickSetup.opencodeManualSettings" : "missions.quickSetup.opencodeManual")}</p>
      : <label className="mission-quick-setup-model">{t("missions.quickSetup.model")}
        {choices.length>0 ? <select value={manualEntry ? CUSTOM_MODEL_OPTION : model} disabled={busy || missing} data-testid="quick-setup-model"
          onChange={e=>{const picked=e.target.value;if (picked===CUSTOM_MODEL_OPTION) {setManual(true);onModel("");} else {setManual(false);onModel(picked);}}}>
          {choices.map(id=><option key={id} value={id}>{id===detected.proven_model_id ? t("missions.quickSetup.modelVerified",{model:id}) : id}</option>)}
          {/* The daemon refuses any other id on the MiniMax route. */}
          {route.keyStore==="minimax" ? null : <option value={CUSTOM_MODEL_OPTION}>{t("missions.quickSetup.modelCustom")}</option>}
        </select> : null}
        {manualEntry ? <input value={model} disabled={busy || missing} autoComplete="off" spellCheck={false} data-testid="quick-setup-model-manual"
          aria-label={t("missions.quickSetup.modelCustomInput")} onChange={e=>onModel(e.target.value)}/> : null}
      </label>}
    {!opencode && !missing && <EffortSelect name={name + " · " + trimmed} levels={levels} showDefault={!!trimmed}
      value={effort} invalid={invalidEffort} describedBy={invalidEffort ? effortHintId : undefined} disabled={busy} change={onEffort} />}
    {invalidEffort && <p id={effortHintId} role="status" className="mission-quick-setup-reason">
      {t("missions.teamPicker.effortUnavailable", { model: trimmed, effort })}
    </p>}
    {unverified ? (canConsent && experimentalShape ? <div className="mission-quick-setup-experimental" data-testid="quick-setup-experimental">
      <label className="mission-quick-setup-experimental-toggle">
        <input type="checkbox" checked={consented} disabled={busy} aria-describedby={riskId}
          data-testid="quick-setup-experimental-consent" onChange={e=>onConsent(e.target.checked)}/>
        {t("missions.quickSetup.experimental.use")}
      </label>
      <p id={riskId} className="mission-quick-setup-experimental-risk">
        {route.keyStore ? t(`missions.quickSetup.experimental.${route.keyStore}Risk`) : t("missions.quickSetup.experimental.risk",{version})}</p>
      {experimentalShape.requireReview ? null
        : <p className="mission-quick-setup-experimental-note" data-testid="quick-setup-experimental-quick-only">{t("missions.quickSetup.experimental.quickOnly")}</p>}
    </div> : <p className="mission-quick-setup-reason" data-testid="quick-setup-experimental-unavailable">{t("missions.quickSetup.experimental.unavailable")}</p>) : null}
    {opencode && installed && detected.program && onOpenCodeSetup
      ? <button type="button" disabled={busy} onClick={()=>onOpenCodeSetup(detected.program)}>
          {t(compact ? "missions.create.openSettings" : "missions.settings.advanced")}
        </button>
      : <button type="button" disabled={disabled} aria-busy={running}
          aria-describedby={!installed ? probeId : invalidEffort ? effortHintId : needsModel || consentMissing || keyBlocked ? reasonId : undefined}
          onClick={onCreate}>{t("missions.quickSetup.create")}</button>}
    {keyBlocked?<p id={reasonId} className="mission-quick-setup-reason">{t(`missions.quickSetup.${route.keyStore}KeyRequired`)}</p>
      :needsModel?<p id={reasonId} className="mission-quick-setup-reason">{t("missions.quickSetup.modelRequired")}</p>
      :consentMissing?<p id={reasonId} className="mission-quick-setup-reason">{t("missions.quickSetup.experimental.consentRequired")}</p>:null}
    {keyBlocked && installed ? <button type="button" className="link" disabled={busy} aria-describedby={reasonId}
      onClick={()=>useWorkbenchStore.getState().openSettings("integrations")}>
      {t("missions.create.openSettings")} → {t("settings.integrations")}
    </button> : null}
    {status?<p role={status.tone==="blocked" || status.tone==="error" ? "alert" : "status"}
      className={`mission-quick-setup-status is-${status.tone}`}>{status.text}</p>:null}
  </div>;
}
