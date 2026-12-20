import { type Ref, useImperativeHandle, useCallback, useEffect, useId, useRef, useState } from "react";
import type { DaemonClient } from "../daemon/client";
import type { Binding } from "../../generated/Binding";
import type { BindingProbeResult } from "../../generated/BindingProbeResult";
import type { CompatibilityGrade } from "../../generated/CompatibilityGrade";
import type { DetectedRuntime } from "../../generated/DetectedRuntime";
import type { Role } from "../../generated/Role";
import type { RuntimeDetectResult } from "../../generated/RuntimeDetectResult";
import { roleLabel, runtimeNames } from "./labels";
import type { TeamTemplate } from "../../generated/TeamTemplate";
import { useI18n, type MessageParams } from "../../i18n";
import { registerCatalog } from "../../i18n/core";
import { missionSetupCatalog } from "../../i18n/missionSetupCatalog";
import { ZAI_MAIN_MODELS } from "../../store/preferences";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { openExternal } from "../security/linkOpener";
import { isTauri } from "../bridge/ipc";
import { SUBSCRIPTION_REFRESH_EVENT, getMinimaxKeyStatus, getZaiKeyStatus } from "../subscriptions/client";
import { bindingSupportsRole } from "./bindingSupport";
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
interface ActionStatus { route: string; tone: Tone; message: Message }

export type PrepareRoles = () => Promise<TeamTemplate["role_bindings"] | null>;
interface MissionTeamProps {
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
  onTeamCreated?: (template: TeamTemplate) => void;
  /**
   * The daemon stored this connection (right after saving, and again after the probe
   * records its result) — even when setup stops before a team is created.
   */
  onBindingSaved?: (binding: Binding) => void;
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
async function probeRoute(client: DaemonClient, route: SetupRoute, model: string, experimentalVersion: string | null,
  report: (tone: Tone, message: Message) => void, onBindingSaved?: (binding: Binding) => void) {
  const {program,runtime}=route.detected,provider=route.provider;
  const {bindings}=await client.bindingList();
  const existing=bindings.find(b=>b.runtime===runtime && b.program===program && b.provider_id===provider && b.model_id===model
    && b.auth_route==="subscription" && b.credential_ref===null && b.endpoint_ref===null && b.enabled);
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
      ...newBinding(runtime),label:`${route.label} · ${model}`,program,provider_id:provider,model_id:model,
      auth_route:"subscription",credential_ref:null,endpoint_ref:null,enabled:true,experimental_version:experimentalVersion,
    }})).binding;
    onBindingSaved?.(binding);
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
  onBindingSaved?.(probe.binding);
  if (probe.installation!=="verified") {
    report("blocked",{probeStatus:probe.installation});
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
export function QuickSetup({client, missionTeam, compact=false, settingId, headingRef, onTeamCreated, onBindingSaved, onDetected, onOpenCodeSetup, onOpenSettings}: QuickSetupProps): JSX.Element {
  const {t}=useI18n();
  const [runtimes,setRuntimes]=useState<DetectedRuntime[]>([]);
  const [loading,setLoading]=useState(true),[detectError,setDetectError]=useState<string|null>(null);
  const [models,setModels]=useState<Partial<Record<string, string>>>({});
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
      setModels(previous=>{
        const next: Partial<Record<string, string>>={};
        for (const route of setupRoutes(result.runtimes)) {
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
    const report=(tone: Tone, message: Message)=>{if (mounted.current) setStatus({route:route.key,tone,message});};
    inFlight.current=true;setBusy(route.key);
    try {
      const probe=await probeRoute(client,route,model,experimentalVersion,report,binding=>{
        if (mounted.current) onBindingSaved?.(binding);
      });
      if (!probe) return;
      // `supported: true` counts whether it comes from evidence or from the experimental opt-in.
      const supported=teamRoles.filter(role=>bindingSupportsRole(probe.binding,role));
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
      let template=templates.find(candidate=>candidate.repository_id===null
        && candidate.policy.require_independent_review===plan.requireReview
        && candidate.role_bindings.length===plan.roles.length
        && plan.roles.every(role=>candidate.role_bindings.some(entry=>entry.role===role && entry.primary_binding_id===id)));
      if (!template) {
        const policy=missionPolicy([id]);
        template=(await client.templateSave({request_id:newRequestId(),expected_revision:"0",template:{
          id:newRequestId(),revision:"0",
          label:plan.requireReview ? probe.binding.label : t("missions.quickSetup.reviewSkippedLabel",{label:probe.binding.label}),
          repository_id:null,
          role_bindings:plan.roles.map(role=>({role,primary_binding_id:id,fallback_binding_ids:[]})),
          policy:plan.requireReview ? policy : {...policy,allowed_roles:[...plan.roles],require_independent_review:false},
        }})).template;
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
          setStatus(current=>current?.route===route.key ? null : current);
        }}
        consented={!!route.detected.version && consents[route.key]===route.detected.version}
        onConsent={accepted=>setConsents(previous=>({...previous,[route.key]:accepted && route.detected.version ? route.detected.version : undefined}))}
        busy={busy!==null || loading || !!missionTeam?.disabled} running={busy===route.key} onCreate={()=>{rememberFocus();void createTeam(route);}}
        status={status?.route===route.key ? {tone:status.tone,text:render(status.message)} : null}/>)}
    </div>:null;
  return <section className={`mission-quick-setup${compact?" is-compact":""}`} data-testid="mission-quick-setup" data-setting-id={settingId} aria-busy={loading || busy!==null}>
    {compact?null:<>
      <h3 ref={headingRef} tabIndex={-1}>{t("missions.quickSetup.title")}</h3>
      <p className="muted">{t("missions.quickSetup.intro")}</p>
    </>}
    {missionTeam && <MissionTeamPicker {...missionTeam} client={client} routes={routes} keys={keys}
      checking={loading || busy!==null} runtimes={runtimes} />}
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
    {missionTeam && cards ? <details className="mission-team-single">
      <summary>{t("missions.teamPicker.single")}</summary>
      {cards}
    </details> : cards}
  </section>;
}

type TeamOption = {
  id: string;
  runtime: Binding["runtime"];
  label: string;
  roles: Role[];
  automatic: boolean;
  source: { saved: Binding } | { route: SetupRoute; model: string; consent: string | null };
};

function MissionTeamPicker({ client, routes, keys, runtimes, template, autoAssign, requireReview, disabled, checking, prepare, onReady, onHint, onSave, saving }:
  MissionTeamProps & { client: DaemonClient; routes: SetupRoute[]; keys: Record<KeyStore, boolean | null>;
    runtimes: DetectedRuntime[]; checking: boolean }) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<Binding[]>([]);
  const [catalogError, setCatalogError] = useState(false);
  const [teamName, setTeamName] = useState("");
  const saveButton = useRef<HTMLButtonElement>(null);
  const [picks, setPicks] = useState<Partial<Record<Role, string>>>({});
  const [customizing, setCustomizing] = useState(false);
  const [previous, setPrevious] = useState<typeof picks | null>(null);
  const [consent, setConsent] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    if (!checking) void client.bindingList().then(result => {
      if (alive) { setSaved(result.bindings); setCatalogError(false); }
    }, () => {
      if (alive) { setSaved([]); setCatalogError(true); }
    });
    return () => { alive = false; };
  }, [client, runtimes, checking]);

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
        source: { route, model, consent: experimental ? cli.version : null },
      });
    }
  }
  for (const binding of saved) {
    const roles = teamRoles.filter(role => bindingSupportsRole(binding, role));
    if (roles.length) choices.push({
      id: binding.id, runtime: binding.runtime, roles, automatic: false,
      label: [...new Set([runtimeNames[binding.runtime], binding.label, binding.model_id])].join(" · "),
      source: { saved: binding },
    });
  }
  const roles = teamRoles.filter(role => requireReview || role !== "reviewer");
  const available = (role: Role) => choices.filter(option => option.roles.includes(role));
  const assignments = roles.map(role => ({ role, choice: available(role).find(option => option.id === picks[role]) }));
  const selected = [...new Set(assignments.flatMap(({ choice }) => choice ? [choice] : []))];
  const risks = selected.filter(({ source }) => "consent" in source && source.consent);
  const signature = JSON.stringify(risks.map(({ id, source }) => [id, "consent" in source && source.consent]));
  const complete = assignments.every(({ role, choice }) => choice || (role === "integrator" && !picks[role]));
  const ready = complete && !checking && (!risks.length || consent === signature);
  useEffect(() => {
    onReady(ready);
    return () => onReady(false);
  }, [ready, onReady]);
  const hint = checking ? t("missions.create.submitReason.checking")
    : !choices.some(option => option.roles.length) ? t("missions.teamPicker.unavailable")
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
    const next = selects.find(select => !select.value && select.required)
      ?? editor.current.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? selects[0];
    next?.focus();
  }, [picks, customizing]);
  const update = (next: typeof picks, undo = false) => {
    restoreFocus.current = !!editor.current?.contains(document.activeElement);
    setCustomizing(true);
    setPrevious(undo ? null : picks);
    setPicks(next);
    setConsent("");
    setError("");
  };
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
      if (option.automatic && !byCli.has(option.runtime)) byCli.set(option.runtime, option);
    }
    return [role, [...byCli.values()]] as const;
  }));
  const unassigned = [...defaults].filter(([role, options]) => !picks[role] && options.length);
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
      ? options.filter(({ source }) => "route" in source && !source.consent && source.route.detected.login === "found")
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
    if (!autoAssign || template || checking || disabled || customizing || !canFill) return;
    const next = distribute(true);
    if (roles.every(role => role === "integrator" || next[role]) && roles.some(role => next[role] !== picks[role])) {
      setPicks(next);
    }
  });
  const compactTeam = autoAssign && !customizing && complete && !risks.length && !error;

  // Only the mission owns this mapping. A shared model is checked once, then checked for every assigned role.
  useImperativeHandle(prepare, () => !ready ? null : async () => {
    setError("");
    const resolved = new Map<TeamOption, Binding>();
    const latest = selected.some(({ source }) => "saved" in source) ? (await client.bindingList()).bindings : [];
    const result: TeamTemplate["role_bindings"] = [];
    for (const { role, choice } of assignments) {
      if (!choice) continue;
      let binding = resolved.get(choice);
      let failure = "";
      if (!binding) {
        const source = choice.source;
        if ("saved" in source) {
          binding = latest.find(item => item.id === source.saved.id && item.revision === source.saved.revision);
        } else {
          const probe = await probeRoute(client, source.route, source.model, source.consent, (_tone, message) => {
            if ("probeError" in message) failure = missionError(t, message.probeError).message;
            if ("probeStatus" in message) failure = t(`missions.settings.probeStatus.${message.probeStatus}`);
          });
          binding = probe?.binding;
        }
      }
      if (!binding || !bindingSupportsRole(binding, role)) {
        setError([t("missions.teamPicker.failed", { role: roleLabel(t, role), model: choice.label }), failure].filter(Boolean).join(" "));
        return null;
      }
      resolved.set(choice, binding);
      result.push({ role, primary_binding_id: binding.id, fallback_binding_ids: [] });
    }
    return result;
  });

  const locked = disabled || checking;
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
      {compactTeam && <button type="button" disabled={locked} data-testid="edit-cli-team"
        onClick={() => { restoreFocus.current = true; setCustomizing(true); }}>{t("missions.teamPicker.edit")}</button>}
      {!compactTeam && (canFill || !hasPicks) && <button type="button" data-testid="assign-clis" disabled={locked || !canFill}
        onClick={() => update(distribute(false))}>{t(hasPicks ? "missions.teamPicker.fill" : "missions.teamPicker.auto")}</button>}
      {!compactTeam && !canFill && complete && <span>✓ {t("missions.teamPicker.assigned")}</span>}
    </div>
    {template && !hasPicks && Object.keys(templatePicks).length > 0 &&
      <button type="button" className="mission-role-copy" disabled={locked} onClick={() => update(templatePicks)}>
        {t("missions.teamPicker.copy", { team: template.label })}
      </button>}
    {compactTeam && <div className="mission-role-preview" data-testid="auto-cli-team">
      {selected.map(option => <div key={option.id}>
        <strong>{option.label}</strong>
        <span>{assignments.filter(item => item.choice === option).map(item => roleLabel(t, item.role)).join(" · ")}</span>
      </div>)}
    </div>}
    {!compactTeam && (hasPicks || previous) && <div className="mission-role-mix">
      {[...distribution].map(([runtime, count]) =>
        <span key={runtime} data-cli={runtime}>{runtimeNames[runtime]} <b>× {count}</b></span>)}
      {hasPicks && <button type="button" className="link" disabled={locked} onClick={() => update({})}>
        {t("missions.teamPicker.clear")}
      </button>}
      {previous && <button type="button" className="link" disabled={locked} onClick={() => update(previous, true)}>
        {t("missions.teamPicker.undo")}
      </button>}
    </div>}
    {!compactTeam && roles.map(role => {
      const options = available(role);
      const current = options.find(option => option.id === picks[role]);
      const shortcuts = defaults.get(role) ?? [];
      return <div className="mission-role-line" key={role} data-cli={current?.runtime}>
        <span>{roleLabel(t, role)}</span>
        {shortcuts.length > 1 && <div className="mission-role-shortcuts" role="group" aria-label={roleLabel(t, role)}>
          {shortcuts.map(option => {
            const { runtime } = option;
            const active = current?.runtime === runtime;
            return <button type="button" key={runtime} disabled={locked} data-cli={runtime}
              aria-pressed={active} title={active && current ? current.label : option.label}
              onClick={() => { if (!active) update({ ...picks, [role]: option.id }); }}>
              {runtimeNames[runtime]}
            </button>;
          })}
        </div>}
        <select required={role !== "integrator"} aria-label={roleLabel(t, role)} data-testid={`assign-${role}`} disabled={locked}
          value={picks[role] ?? ""} onChange={event => update({ ...picks, [role]: event.target.value })}>
          {!current && picks[role] && <option value={picks[role]} disabled>{t("missions.office.modelUnknown")}</option>}
          <option value="">{t(role === "integrator" ? "missions.create.optional" : "missions.settings.selectModel")}</option>
          {options.filter(option => "route" in option.source).map(option =>
            <option key={option.id} value={option.id}>{option.label}</option>)}
          {options.some(option => "saved" in option.source) && <optgroup label={t("missions.settings.savedConnections")}>
            {options.filter(option => "saved" in option.source).map(option =>
              <option key={option.id} value={option.id}>{option.label}</option>)}
          </optgroup>}
        </select>
      </div>;
    })}
    {!compactTeam && !hint && <p className="muted" role="status">{selected.length
      ? t("missions.teamPicker.summary")
      : t("missions.teamPicker.hint")}</p>}
    {risks.length > 0 && <div className="mission-quick-setup-experimental">
      <label><input type="checkbox" checked={consent === signature} disabled={locked}
        onChange={event => setConsent(event.target.checked ? signature : "")} />
        {t("missions.quickSetup.experimental.use")}</label>
      <p>{t("missions.settings.teamExperimentalRisk", { models: risks.map(option => option.label).join(", ") })}</p>
    </div>}
    {hint && !checking && <p role="status">{hint}</p>}
    {onSave && <details className="mission-role-save">
      <summary>{t("missions.teamPicker.saveAs")}</summary>
      <p className="muted">{t("missions.teamPicker.saveHint")}</p>
      <div>
        <input type="text" data-testid="role-team-name" value={teamName} disabled={locked}
          aria-label={t("missions.settings.teamName")} placeholder={t("missions.settings.teamName")}
          onChange={event => { setTeamName(event.target.value); setError(""); }}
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

function RuntimeCard({route, compact, storedKey, model, onModel, consented, onConsent, busy, running, onCreate, onOpenCodeSetup, status}: {
  onOpenCodeSetup?: QuickSetupProps["onOpenCodeSetup"];
  route: SetupRoute; compact: boolean; storedKey: boolean | null; model: string; onModel: (value: string) => void;
  consented: boolean; onConsent: (accepted: boolean) => void;
  busy: boolean; running: boolean; onCreate: () => void; status: {tone: Tone; text: string} | null;
}): JSX.Element {
  const {t}=useI18n();
  const reasonId=useId(),riskId=useId(),probeId=useId();
  const detected=route.detected;
  const name=route.label;
  const grade=routeGrade(route);
  const missing=detected.installation==="not_found" || (detected.installation==="verified" && grade==="not_installed");
  const opencode=detected.runtime==="opencode";
  const verifiedRoles=teamRoles.filter(role=>detected.verified_roles.includes(role));
  const choices=routeModelChoices(route);
  // Manual entry is a mode, not a value: while it is on, the select stays on "enter manually" even
  // when the typed id happens to match a choice, so the text field does not vanish mid-word.
  const [manual,setManual]=useState(false);
  const manualEntry=choices.length===0 || manual || !choices.includes(model);
  const trimmed=model.trim();
  const installed=!missing && detected.installation==="verified";
  // Consent is needed only where this version has no evidence at all — a model other than the
  // pinned one is not a reason to ask (11 §8).
  const unverified=installed && !opencode && isUnverifiedGrade(grade);
  const experimentalShape=quickTeamShape(experimentalRoles(detected));
  const canConsent=unverified && experimentalShape!==null && !!detected.version;
  const needsConsent=unverified && !consented;
  // A key the store does not have is the one thing this card cannot fix on its own.
  const keyBlocked=route.keyStore!==null && storedKey===false;
  const disabled=busy || missing || opencode || !installed || !trimmed || needsConsent || keyBlocked || (unverified && !canConsent);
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
      : <button type="button" disabled={disabled} aria-busy={running} aria-describedby={!installed?probeId:needsModel || consentMissing || keyBlocked?reasonId:undefined} onClick={onCreate}>{t("missions.quickSetup.create")}</button>}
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
