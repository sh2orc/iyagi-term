/**
 * CLI 프로필 편집 폼 (04 §5, 02 §3 마지막 문단, 01 §7).
 *
 * 폼을 열면 SystemProbe.listClis()로 codex/claude/opencode/kimi/mcode 후보를
 * 제안한다(실행 파일 경로 · symlink target · 설치 형태 표시). 사용자는
 * 후보를 고르거나 절대 경로를 직접 입력한다. 버전은 "검증된 version
 * query"만 2초 timeout으로 조회하고 결과가 없으면 "감지 안 됨"을
 * 보여 준다 — 절대 값을 만들지 않는다.
 *
 * Windows에서 .cmd/.bat/.ps1 shim은 관리 직접 실행이 금지되므로
 * (a) 일반 셸 실행 안내와 (b) interpreter 실행 파일 + argv prefix
 * 형태 등록 안내를 제공하고 저장 시·실행 전에 같은 규칙으로 검증한다.
 *
 * env는 값 또는 OS 보안 저장소 참조(secretRef)만 담는다 — raw 비밀
 * 값을 입력받는 필드는 존재하지 않는다(01 §7).
 */

import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Capabilities } from "../../generated/Capabilities";
import { useI18n } from "../../i18n";
import type { SystemProbe } from "./probeTypes";
import {
  DISCOVERY_IDLE,
  VERSION_PROBE_IDLE,
  candidateSummary,
  candidatesForKind,
  discoverClis,
  interpreterSuggestionFor,
  queryVersionWithTimeout,
  versionProbeText,
  type DiscoveryState,
  type VersionProbeState,
} from "./probe";
import type { CliKind, LaunchProfile, ProfileEnvEntry, ProfileInterpreter } from "./types";
import { CLI_KIND_LABELS, defaultCliCapabilities, effectiveCommand } from "./types";
import {
  argvBudgetMessage,
  normalizeProgramPath,
  parseArgvText,
  validateArgvBudget,
  validateCwd,
  validateEnvEntries,
  validateProgram,
  type EnvValidationIssue,
  type PlatformFlag,
} from "./validation";
import { defaultPolicyDraft, draftToProfilePolicy, fromProfilePolicy, type PolicyDraft } from "./policyDraft";
import { PolicyEditor } from "./PolicyEditor";
import { profileLabelError, useProfilesStore } from "./profileStore";

export interface ProfileFormProps {
  /** null이면 새 프로필. */
  profile: LaunchProfile | null;
  probe?: SystemProbe | null;
  platform?: PlatformFlag;
  capabilities?: Capabilities | null;
  onSaved?: (id: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onCancel?: () => void;
}

interface ProfileFormDraft {
  label: string;
  kind: CliKind;
  program: string;
  argvPrefixText: string;
  argvJson: boolean;
  cwd: string;
  notes: string;
  env: ProfileEnvEntry[];
  interpreterEnabled: boolean;
  interpreterExecutable: string;
  interpreterPrefixText: string;
  interpreterJson: boolean;
  policy: PolicyDraft;
}

interface EnvFormError {
  issues: EnvValidationIssue[];
  focusFirst: boolean;
}

type FieldError = { field: keyof ProfileFormDraft; message: string; argvBudget?: boolean };

// 한 줄 입력은 빈 줄과 양끝 공백을 버린다. 백업의 인수 경계가 바뀌는 경우에만 JSON을 쓴다.
function needsJson(arg: string): boolean {
  return !arg || arg !== arg.trim() || /[\r\n]/.test(arg);
}

function readArguments(text: string, json: boolean): string[] | null {
  if (!json) return parseArgvText(text);
  try {
    const args: unknown = JSON.parse(text);
    return Array.isArray(args) && args.every(arg => typeof arg === "string") ? args : null;
  } catch {
    return null;
  }
}

function initialDraft(profile: LaunchProfile | null): ProfileFormDraft {
  const argv = profile?.descriptor.argv_prefix ?? [];
  const script = profile?.interpreter?.scriptArgvPrefix ?? [];
  const argvJson = argv.some(needsJson);
  const interpreterJson = script.some(needsJson);
  return {
    label: profile?.label ?? "",
    kind: profile?.descriptor.kind ?? "custom",
    program: profile?.descriptor.program ?? "",
    argvJson,
    argvPrefixText: argvJson ? JSON.stringify(argv, null, 2) : argv.join("\n"),
    cwd: profile?.cwd ?? "",
    notes: profile?.notes ?? "",
    env: profile ? profile.env.map((e) => ({ ...e })) : [],
    interpreterEnabled: profile?.interpreter !== null && profile?.interpreter !== undefined,
    interpreterExecutable: profile?.interpreter?.executable ?? "",
    interpreterJson,
    interpreterPrefixText: interpreterJson ? JSON.stringify(script, null, 2) : script.join("\n"),
    policy: profile ? fromProfilePolicy(profile.policy) : defaultPolicyDraft(),
  };
}

export function ProfileForm(props: ProfileFormProps): JSX.Element {
  const { t } = useI18n();
  const platform = props.platform ?? "windows";
  const addProfile = useProfilesStore((s) => s.addProfile);
  const updateProfile = useProfilesStore((s) => s.updateProfile);

  const [draft, setDraft] = useState<ProfileFormDraft>(() => initialDraft(props.profile));
  const [savedDraft, setSavedDraft] = useState(draft);
  const { onDirtyChange } = props;
  useLayoutEffect(() => {
    onDirtyChange?.(draft !== savedDraft && JSON.stringify(draft) !== JSON.stringify(savedDraft));
  }, [draft, savedDraft, onDirtyChange]);
  useLayoutEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const [lastProbe, setLastProbe] = useState<(VersionProbeState & { program: string }) | null>(null);
  const [discovery, setDiscovery] = useState<DiscoveryState>(DISCOVERY_IDLE);
  const [discoveryAttempt, setDiscoveryAttempt] = useState(0);
  const [error, setError] = useState<string | FieldError | EnvFormError | null>(null);
  const [saveFailureCount, setSaveFailureCount] = useState(0);
  const [saved, setSaved] = useState(false);
  const submittedDraft = useRef<ProfileFormDraft | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const errorId = useId();
  const fieldError = error && typeof error !== "string" && "field" in error ? error : null;
  const envError = error && typeof error !== "string" && "issues" in error ? error : null;
  const invalidProps = (field: keyof ProfileFormDraft) => fieldError?.field === field
    ? { "aria-invalid": true, "aria-describedby": errorId } : {};
  const fieldNotice = (field: keyof ProfileFormDraft) => fieldError?.field === field
    ? <p id={errorId} className="workload-notice notice-warn" role="alert">{fieldError.message}</p> : null;
  const errorSummary = typeof error === "string" ? error
    : envError?.issues.map(i => (i.key ? `${i.key}: ${i.message}` : i.message)).join("\n");
  // 오류 설명이 연결된 뒤 첫 입력 칸으로 이동한다. 수정 중에는 초점을 옮기지 않는다.
  useEffect(() => {
    if (fieldError || envError?.focusFirst) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [fieldError, envError]);

  const program = normalizeProgramPath(draft.program, platform);
  const stored = props.profile?.descriptor;
  const sameProgram = stored && program && normalizeProgramPath(stored.program, platform) === program;
  const savedVersion = sameProgram ? stored.detected_version : null;
  const versionProbe: VersionProbeState = lastProbe?.program === program ? lastProbe
    : savedVersion !== null ? { status: "value", value: savedVersion } : VERSION_PROBE_IDLE;

  // 폼을 열면 CLI 후보를 탐지한다(04 §5). 실패해도 폼은 직접 입력으로 동작.
  useEffect(() => {
    let alive = true;
    setDiscovery({ status: "pending", candidates: [], error: null });
    void discoverClis(props.probe ?? null).then((state) => {
      if (alive) setDiscovery(state);
    });
    return () => {
      alive = false;
    };
  }, [props.probe, discoveryAttempt]);

  // 고치는 순간 "저장했습니다"는 더는 사실이 아니다 — 남아 있으면 저장 안 한 내용도, 실패한 저장도 저장된 것처럼 보였다.
  const patch = useCallback((p: Partial<ProfileFormDraft>): void => {
    setSaved(false);
    if (fieldError) {
      const { field } = fieldError;
      const modeChanged = "interpreterEnabled" in p &&
        (field === "program" || field === "interpreterExecutable" || field === "interpreterPrefixText");
      const argsChanged = fieldError.argvBudget &&
        ("argvPrefixText" in p || "interpreterPrefixText" in p || "interpreterEnabled" in p);
      if (field === "label" && p.label !== undefined) {
        const message = profileLabelError(useProfilesStore.getState().profiles, p.label.trim(), props.profile?.id);
        if (message !== fieldError.message) setError(message ? { field, message } : null);
      } else if (field in p || modeChanged || argsChanged) setError(null);
    }
    if (p.env && envError) {
      // 행 삭제나 이름 변경은 다른 행의 위치와 중복 여부도 바꾼다.
      const { issues } = validateEnvEntries(p.env);
      setError(issues.length ? { issues, focusFirst: false } : null);
    }
    setDraft((d) => ({ ...d, ...p }));
  }, [fieldError, envError, props.profile?.id]);

  const suggestions = useMemo(
    () => (discovery.status === "ready" ? candidatesForKind(discovery.candidates, draft.kind) : []),
    [discovery, draft.kind],
  );

  const argv = readArguments(draft.argvPrefixText, draft.argvJson);
  const script = draft.interpreterEnabled ? readArguments(draft.interpreterPrefixText, draft.interpreterJson) : [];
  const interpreter: ProfileInterpreter | null = draft.interpreterEnabled
    ? {
        executable: draft.interpreterExecutable.trim(),
        scriptArgvPrefix: script ?? [],
      }
    : null;

  // "그대로 실행되는 형태" 미리보기 — normalizeProgramPath로 표시 경로를 고정.
  const preview = effectiveCommand(
    {
      descriptor: {
        kind: draft.kind,
        program,
        argv_prefix: argv ?? [],
        detected_version: null,
        transport: "pty",
        capabilities: defaultCliCapabilities(),
      },
      interpreter,
    },
    [],
  );

  const runVersionQuery = async (): Promise<void> => {
    if (!props.probe || !program || versionProbe.status === "pending") return;
    setSaved(false);
    const request = { program, status: "pending", value: null } as const;
    setLastProbe(request);
    const value = await queryVersionWithTimeout(props.probe, program);
    setLastProbe(current => current === request
      ? { program, status: value === null ? "unavailable" : "value", value }
      : current);
  };

  const save = (): void => {
    // 저장 직후 버튼이 다시 그려지기 전의 연속 제출도 막는다.
    if (versionProbe.status === "pending" || saved || submittedDraft.current === draft) return;
    setError(null);
    setSaved(false);
    const label = draft.label.trim();
    const labelError = profileLabelError(useProfilesStore.getState().profiles, label, props.profile?.id);
    if (labelError) {
      setError({ field: "label", message: labelError });
      return;
    }
    const programCheck = validateProgram({ program, platform, interpreter });
    if (!programCheck.ok && programCheck.field === "program") {
      setError(programCheck);
      return;
    }
    if (argv === null) {
      setError({ field: "argvPrefixText", message: t("profile.error.argvJson") });
      return;
    }
    if (!programCheck.ok) {
      const issue = script === null && programCheck.field === "interpreterPrefixText"
        ? { ...programCheck, message: t("profile.error.argvJson") } : programCheck;
      setError(platform === "windows" ? issue : issue.message);
      return;
    }
    const budgetError = argvBudgetMessage(validateArgvBudget(preview.argv));
    if (budgetError) {
      const field = interpreter && !validateArgvBudget(interpreter.scriptArgvPrefix).ok
        ? "interpreterPrefixText" : "argvPrefixText";
      setError({ field, message: budgetError, argvBudget: true });
      return;
    }
    if (draft.cwd.trim()) {
      const cwdCheck = validateCwd(draft.cwd.trim(), platform);
      if (!cwdCheck.ok) {
        setError({ field: "cwd", message: cwdCheck.message });
        return;
      }
    }
    const envCheck = validateEnvEntries(draft.env);
    if (!envCheck.ok) {
      setError({ issues: envCheck.issues, focusFirst: true });
      return;
    }
    const nextProfile = {
      label,
      descriptor: {
        kind: draft.kind,
        program,
        argv_prefix: argv,
        detected_version: versionProbe.value ?? savedVersion,
        transport: "pty" as const,
        capabilities: sameProgram && stored.kind === draft.kind ? stored.capabilities : defaultCliCapabilities(),
      },
      cwd: draft.cwd.trim(),
      policy: draftToProfilePolicy(draft.policy),
      env: draft.env,
      notes: draft.notes,
      interpreter,
    };
    // 저장 완료를 알리기 전에 새로고침 후에도 읽을 수 있도록 저장소에 기록해야 한다.
    const result = props.profile
      ? updateProfile(props.profile.id, nextProfile, "persistent")
      : addProfile(nextProfile, "persistent");
    if (!result.ok) {
      // 같은 오류로 재시도가 실패해도 기존 alert 안의 문구를 다시 공지한다.
      setSaveFailureCount(count => count + 1);
      setError(result.error);
      return;
    }
    const savedFields = {
      ...draft, label, program, cwd: nextProfile.cwd,
      interpreterExecutable: interpreter?.executable ?? draft.interpreterExecutable,
    };
    submittedDraft.current = draft;
    setDraft(savedFields);
    setSavedDraft(savedFields);
    setSaved(true);
    props.onSaved?.(props.profile ? props.profile.id : (result.id ?? ""));
  };

  return (
    <form
      ref={form}
      className="profile-form"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <h3>{props.profile ? t("profile.form.editTitle", { label: props.profile.label }) : t("profile.form.newTitle")}</h3>

      <label>
        {t("profile.form.name")}
        <input value={draft.label} onChange={(e) => patch({ label: e.target.value })} aria-required="true" aria-label={t("profile.form.nameAria")} {...invalidProps("label")} />
      </label>
      {fieldNotice("label")}
      <label>
        {t("profile.form.kind")}
        <select value={draft.kind} onChange={(e) => patch({ kind: e.target.value as CliKind })} aria-label={t("profile.form.kindAria")}>
          {(Object.keys(CLI_KIND_LABELS) as CliKind[]).map((kind) => (
            <option key={kind} value={kind}>
              {CLI_KIND_LABELS[kind]}
            </option>
          ))}
        </select>
      </label>

      <fieldset className="discovery-box">
        <legend>{t("profile.form.discovery")}</legend>
        {discovery.status === "pending" ? <p role="status" className="muted">{t("profile.form.discovering")}</p> : null}
        {discovery.status === "failed" && (
          <p role="alert" className="workload-notice">{discovery.error ?? t("profile.form.discoveryFailed")}</p>
        )}
        {discovery.status === "ready" && suggestions.length === 0 ? (
          <p className="muted">{t(!props.probe ? "profile.form.noProbe"
            : discovery.candidates.length === 0 ? "profile.form.noneDiscovered" : "profile.form.noCandidates")}</p>
        ) : null}
        {props.probe && (discovery.status === "failed" ||
          (discovery.status === "ready" && draft.kind !== "custom" && suggestions.length === 0)) && (
          <button type="button" onClick={() => setDiscoveryAttempt(n => n + 1)}>{t("profile.form.retryDiscovery")}</button>
        )}
        {suggestions.map((candidate) => {
          const interp = interpreterSuggestionFor(candidate, platform);
          return (
            <div key={candidate.program} className="cli-candidate">
              <label>
                <input
                  type="radio"
                  name="cli-candidate"
                  value={candidate.program}
                  checked={draft.program === candidate.program}
                  onChange={() => patch({ program: candidate.program })}
                />
                {candidateSummary(candidate)}
              </label>
              {interp ? (
                <div className="workload-notice">
                  {interp.reason}
                  <button
                    type="button"
                    onClick={() =>
                      patch({
                        interpreterEnabled: true,
                        interpreterExecutable: "",
                        interpreterJson: false,
                        interpreterPrefixText: interp.scriptArgvPrefix.join("\n"),
                      })
                    }
                  >
                    {t("profile.form.fillInterpreter", { hint: interp.executableHint })}
                  </button>
                </div>
              ) : null}
              {!interp &&
              candidate.resolvedTarget &&
              platform === "windows" &&
              /\.(cmd|bat|ps1)$/i.test(candidate.program) ? (
                <div className="workload-notice">
                  {t("profile.form.shimTargetNotice", { target: candidate.resolvedTarget })}
                  <button type="button" onClick={() => patch({ program: candidate.resolvedTarget ?? "" })}>
                    {t("profile.form.registerTarget")}
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </fieldset>

      <label>
        {t("profile.form.program")}
        <input
          value={draft.program}
          onChange={(e) => patch({ program: e.target.value })}
          placeholder={platform === "windows" ? "C:\\…\\program.exe" : "/usr/local/bin/program"}
          aria-label={t("profile.form.programAria")}
          aria-required="true"
          {...invalidProps("program")}
        />
      </label>
      {fieldNotice("program")}
      <p className="muted" aria-label={t("profile.form.previewAria")}>
        {t("profile.form.preview")} <code>{argv && script
          ? [preview.program, ...preview.argv.map(arg => needsJson(arg) ? JSON.stringify(arg) : arg)].join(" ") || "—"
          : "—"}</code>
      </p>

      <div className="version-row">
        <button
          type="button"
          onClick={() => void runVersionQuery()}
          disabled={!props.probe || !program || versionProbe.status === "pending"}
        >
          {t("profile.form.versionQuery")}
        </button>
        <span aria-live="polite">
          {versionProbe.status === "unavailable" ? t("profile.version.recovery") : versionProbeText(versionProbe)}
        </span>
      </div>

      <label>
        {t(draft.argvJson ? "profile.form.argvJson" : "profile.form.argvPrefix")}
        <textarea
          value={draft.argvPrefixText}
          onChange={(e) => patch({ argvPrefixText: e.target.value })}
          rows={draft.argvJson ? 5 : 2}
          aria-label={t(draft.argvJson ? "profile.form.argvJson" : "profile.form.argvPrefixAria")}
          {...invalidProps("argvPrefixText")}
        />
      </label>
      {fieldNotice("argvPrefixText")}

      {platform === "windows" ? (
        <fieldset className="interpreter-box">
          <legend>{t("profile.form.interpreterLegend")}</legend>
          <label>
            <input
              type="checkbox"
              checked={draft.interpreterEnabled}
              onChange={(e) => patch({ interpreterEnabled: e.target.checked })}
            />
            {t("profile.form.interpreterToggle")}
          </label>
          {draft.interpreterEnabled ? (
            <>
              <label>
                {t("profile.form.interpreterExe")}
                <input
                  value={draft.interpreterExecutable}
                  {...invalidProps("interpreterExecutable")}
                  onChange={(e) => patch({ interpreterExecutable: e.target.value })}
                  placeholder="C:\\Program Files\\nodejs\\node.exe"
                />
              </label>
              {fieldNotice("interpreterExecutable")}
              <label>
                {t(draft.interpreterJson ? "profile.form.scriptJson" : "profile.form.scriptPrefix")}
                <textarea
                  value={draft.interpreterPrefixText}
                  {...invalidProps("interpreterPrefixText")}
                  onChange={(e) => patch({ interpreterPrefixText: e.target.value })}
                  rows={draft.interpreterJson ? 5 : 2}
                  placeholder="C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\…\\cli.js"
                />
              </label>
              {fieldNotice("interpreterPrefixText")}
              <p className="muted">{t("profile.form.interpreterNote")}</p>
            </>
          ) : null}
        </fieldset>
      ) : null}

      <label>
        {t("profile.form.cwd")}
        <input value={draft.cwd} onChange={(e) => patch({ cwd: e.target.value })} aria-label={t("profile.form.cwdAria")} {...invalidProps("cwd")} />
      </label>
      {fieldNotice("cwd")}

      <EnvEditor entries={draft.env} envError={envError} patch={patch} />

      <PolicyEditor
        draft={draft.policy}
        onChange={(p) => patch({ policy: { ...draft.policy, ...p } })}
        capabilities={props.capabilities ?? null}
        idPrefix={`profile-${props.profile?.id ?? "new"}`}
      />

      <label>
        {t("profile.form.notes")}
        <textarea value={draft.notes} onChange={(e) => patch({ notes: e.target.value })} rows={2} />
      </label>

      {errorSummary ? (
        <div className="workload-notice notice-warn" role="alert">
          <pre key={saveFailureCount}>{errorSummary}</pre>
        </div>
      ) : null}
      {saved ? <p role="status">{t("profile.form.saved")}</p> : null}

      <div className="modal-actions">
        {props.onCancel ? (
          <button type="button" onClick={props.onCancel}>
            {t("profile.form.cancel")}
          </button>
        ) : null}
        <button type="submit" disabled={versionProbe.status === "pending" || saved}>
          {t("profile.form.save")}
        </button>
      </div>
    </form>
  );
}

const EnvEditor = memo(function EnvEditor({ entries, envError, patch }: {
  entries: ProfileEnvEntry[];
  envError: EnvFormError | null;
  patch: (change: Pick<ProfileFormDraft, "env">) => void;
}) {
  const { t } = useI18n();
  const envId = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const lastNameInput = useRef<HTMLInputElement>(null);
  const focusAddedRow = useRef(false);
  useLayoutEffect(() => {
    if (!focusAddedRow.current) return;
    focusAddedRow.current = false;
    lastNameInput.current?.focus();
  }, [entries.length]);
  const fieldMessages = new Map<string, string>();
  for (const { index, field, message } of envError?.issues ?? []) {
    const id = `${envId}-${index}-${field}`;
    const previous = fieldMessages.get(id);
    fieldMessages.set(id, previous ? `${previous} ${message}` : message);
  }
  const fieldErrorProps = (id: string) => fieldMessages.has(id)
    ? { "aria-invalid": true, "aria-describedby": id } : {};

  return (
    <fieldset className="env-editor">
      <legend>{t("profile.form.envLegend")}</legend>
      {entries.length === 0 ? <p className="muted">{t("profile.form.envEmpty")}</p> : null}
      {entries.map((entry, index) => {
        const secretMode = entry.secretRef !== null;
        const toggleLabel = entries.length > 1
          ? [t("profile.form.envSecretToggleAria", { index: index + 1 }), entry.key.trim()].filter(Boolean).join(" · ")
          : undefined;
        const keyErrorId = `${envId}-${index}-key`;
        const valueErrorId = `${envId}-${index}-${secretMode ? "secretRef" : "value"}`;
        return (
          <div key={index} className="env-row">
            <input
              ref={index === entries.length - 1 ? lastNameInput : null}
              value={entry.key}
              placeholder={t("profile.form.envName")}
              aria-label={t("profile.form.envNameAria", { index: index + 1 })}
              {...fieldErrorProps(keyErrorId)}
              onChange={(e) => {
                const env = [...entries];
                env[index] = { ...entry, key: e.target.value };
                patch({ env });
              }}
            />
            {secretMode ? (
              <input
                value={entry.secretRef ?? ""}
                placeholder={t("profile.form.envSecretPlaceholder")}
                aria-label={t("profile.form.envSecretAria", { index: index + 1 })}
                {...fieldErrorProps(valueErrorId)}
                onChange={(e) => {
                  const env = [...entries];
                  env[index] = { key: entry.key, value: null, secretRef: e.target.value };
                  patch({ env });
                }}
              />
            ) : (
              <input
                value={entry.value ?? ""}
                placeholder={t("profile.form.envValue")}
                aria-label={t("profile.form.envValueAria", { index: index + 1 })}
                {...fieldErrorProps(valueErrorId)}
                onChange={(e) => {
                  const env = [...entries];
                  env[index] = { key: entry.key, value: e.target.value, secretRef: null };
                  patch({ env });
                }}
              />
            )}
            <label className="muted">
              <input
                type="checkbox"
                checked={secretMode}
                aria-label={toggleLabel}
                onChange={(e) => {
                  const env = [...entries];
                  env[index] = e.target.checked
                    ? { key: entry.key, value: null, secretRef: "" }
                    : { key: entry.key, value: "", secretRef: null };
                  patch({ env });
                }}
              />
              {t("profile.form.envSecretToggle")}
            </label>
            <button
              type="button"
              aria-label={t("profile.form.envRemoveAria", { index: index + 1 })}
              onClick={event => {
                if (index === entries.length - 1 && document.activeElement === event.currentTarget) {
                  addButton.current?.focus();
                }
                patch({ env: entries.filter((_, i) => i !== index) });
              }}
            >
              {t("profile.delete")}
            </button>
            {[keyErrorId, valueErrorId].map(id => fieldMessages.has(id) && (
              <p key={id} id={id} className="env-error">{fieldMessages.get(id)}</p>
            ))}
            {secretMode ? (
              <p className="muted env-secret-note">
                {t("profile.form.envSecretNote")}
              </p>
            ) : null}
          </div>
        );
      })}
      <button
        ref={addButton}
        type="button"
        onClick={() => {
          focusAddedRow.current = true;
          patch({ env: [...entries, { key: "", value: "", secretRef: null }] });
        }}
      >
        {t("profile.form.addEnv")}
      </button>
    </fieldset>
  );
});
